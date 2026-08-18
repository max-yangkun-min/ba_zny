from pathlib import Path

from blade_agent.host.solutions.manifest import load_manifest, load_role_manifest


SOLUTION_ROOT = (
    Path(__file__).parents[1]
    / "builtin"
    / "skills"
    / "connect-blade-agent-frontend"
    / "assets"
    / "resume-assistant-solution"
)
VUE_EXAMPLE_ROOT = Path(__file__).parents[1] / "examples" / "vue-embed"
REPO_ROOT = Path(__file__).parents[1]


def test_resume_assistant_solution_asset_is_loadable() -> None:
    manifest = load_manifest(SOLUTION_ROOT)
    assert manifest.id == "resume-assistant"
    assert [role.id for role in manifest.roles] == ["resume-writer"]

    role = load_role_manifest(SOLUTION_ROOT / "roles" / "resume-writer")
    assert role.local_skills == ("resume-writing",)
    assert (SOLUTION_ROOT / "roles" / "resume-writer" / "AGENTS.md.j2").is_file()
    assert (SOLUTION_ROOT / "skills" / "resume-writing" / "SKILL.md").is_file()


def test_vue_example_embeds_and_uses_resume_solution() -> None:
    app = (VUE_EXAMPLE_ROOT / "src" / "App.vue").read_text(encoding="utf-8")
    assets = (VUE_EXAMPLE_ROOT / "src" / "resume-assets.ts").read_text(encoding="utf-8")
    blade = (VUE_EXAMPLE_ROOT / "src" / "blade.ts").read_text(encoding="utf-8")
    index = (VUE_EXAMPLE_ROOT / "index.html").read_text(encoding="utf-8")
    assert 'path: "solution.yaml"' in assets
    assert 'path: "roles/resume-writer/AGENTS.md.j2"' in assets
    assert "你唯一的业务身份是“简历制作助手”" in assets
    assert "不要罗列 Blade Agent 的通用能力" in assets
    assert 'solution: { files: solutionFiles, role: "resume-writer" }' in app
    assert 'name: "example/resume-export"' in app
    assert "config: { model:" in app
    assert '"输出/简历.md"' in app
    assert 'session.value.downloadFile("输出/简历.md", "简历.md")' in app
    assert 'script.src = `${baUrl}/sdk/blade-agent.js`' in blade
    assert "script.remove()" in blade
    assert "loading = undefined" in blade
    assert "5927/sdk/blade-agent.js" not in index


def test_docker_context_keeps_sdk_api_references() -> None:
    dockerignore = (
        (REPO_ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
    )
    assert "!web/packages/agent-client/public-api.md" in dockerignore
    assert "!web/packages/agent-react/public-api.md" in dockerignore


def test_standard_image_and_release_build_offline_sdk_packages() -> None:
    development_dockerfile = (REPO_ROOT / "cicd" / "Dockerfile").read_text(
        encoding="utf-8"
    )
    release_workflow = (
        REPO_ROOT / ".github" / "workflows" / "app-image-release.yml"
    ).read_text(encoding="utf-8")
    assert "COPY scripts/build-sdk-static-packages.mjs" in development_dockerfile
    assert "node ../scripts/build-sdk-static-packages.mjs" in development_dockerfile
    assert "BLADE_SDK_VERSION: ${{ needs.prepare.outputs.package_version }}" in release_workflow
    assert "PACKAGE_VERSION: ${{ needs.prepare.outputs.package_version }}" in release_workflow


def test_release_only_publishes_public_npm_sdk_packages() -> None:
    release_workflow = (
        REPO_ROOT / ".github" / "workflows" / "app-image-release.yml"
    ).read_text(encoding="utf-8")

    publish_step = release_workflow.split("- name: Publish NPM packages", 1)[1].split(
        "- name: Setup uv", 1
    )[0]
    notification_step = release_workflow.split("- name: Render notification payload", 1)[
        1
    ]

    assert "for pkg in agent-client agent-react; do" in publish_step
    assert "for pkg in agent-client agent-react app-preview; do" not in publish_step
    assert 'name="@blade-hq/app-preview"' not in publish_step
    assert "@blade-hq/app-preview" not in notification_step


def test_old_version_hotfix_also_publishes_sdk_packages() -> None:
    release_workflow = (
        REPO_ROOT / ".github" / "workflows" / "app-image-release.yml"
    ).read_text(encoding="utf-8")

    assert "EVENT_TARGET" in release_workflow
    assert "^release/[0-9]+[.][0-9]+$" in release_workflow
    assert "is_maintenance=true" in release_workflow
    assert "needs.prepare.outputs.is_maintenance != 'true'" in release_workflow
    assert "publish_packages" not in release_workflow
    assert "-hotfix[.]" not in release_workflow


def test_v2610_release_is_temporarily_limited_to_zero_point_zero_prereleases() -> None:
    release_workflow = (
        REPO_ROOT / ".github" / "workflows" / "app-image-release.yml"
    ).read_text(encoding="utf-8")
    tag_guard = (REPO_ROOT / ".github" / "workflows" / "v-tag-guard.yml").read_text(
        encoding="utf-8"
    )

    for workflow in (release_workflow, tag_guard):
        assert '"${' in workflow
        assert "v2610[.]0[.]0-(alpha|beta)[.]" in workflow
        assert "v2610.0.0 正式版发布前" in workflow
        assert "创建正式版 Release 前必须先删除这段临时限制" in workflow


def test_alpha_beta_and_stable_use_the_same_release_pipeline() -> None:
    release_workflow = (
        REPO_ROOT / ".github" / "workflows" / "app-image-release.yml"
    ).read_text(encoding="utf-8")
    package_builder = (REPO_ROOT / "scripts" / "build-sdk-static-packages.mjs").read_text(
        encoding="utf-8"
    )

    assert not (REPO_ROOT / ".github" / "workflows" / "app-image-develop.yml").exists()
    assert "workflow_dispatch:" not in release_workflow
    assert "vX.Y.Z-alpha.N、vX.Y.Z-beta.N 或 vX.Y.Z" in release_workflow
    assert "npm_dist_tag=alpha" in release_workflow
    assert "npm_dist_tag=beta" in release_workflow
    assert "npm_dist_tag=maintenance" in release_workflow
    assert "if: needs.prepare.outputs.publish_packages" not in release_workflow
    assert "Smoke test" not in release_workflow
    assert "/api/health" not in release_workflow
    assert "path: .release-tooling" in release_workflow
    assert 'BLADE_SOURCE_ROOT="${GITHUB_WORKSPACE}"' in release_workflow
    assert "alpha|beta" in package_builder
    assert "process.env.BLADE_SOURCE_ROOT" in package_builder


def test_release_requires_explicit_full_tag_confirmation() -> None:
    skill = (REPO_ROOT / ".claude" / "skills" / "release" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    claude = (REPO_ROOT / "CLAUDE.md").read_text(encoding="utf-8")

    # AGENTS.md 已经只是指向 CLAUDE.md 的指针，不再是第二份规则副本
    for rules in (skill, claude):
        assert "建议" in rules
        assert "理由" in rules
        assert "明确" in rules
        assert "完整 tag" in rules
    assert "唯一完整来源" in skill
    assert "若结果唯一" not in skill
    assert "确认前停止" in skill


def test_frontend_skill_uses_the_public_file_count_api() -> None:
    skill_root = REPO_ROOT / "builtin" / "skills" / "connect-blade-agent-frontend"
    docs = "\n".join(
        path.read_text(encoding="utf-8") for path in skill_root.rglob("*.md")
    )
    assert "session.countFiles()" in docs
    assert ".files.list()" not in docs


def test_frontend_skill_routes_ai_intents_to_app_context_and_business_cli() -> None:
    skill_root = REPO_ROOT / "builtin" / "skills" / "connect-blade-agent-frontend"
    skill = (skill_root / "SKILL.md").read_text(encoding="utf-8")
    operations = (skill_root / "references" / "operations.md").read_text(
        encoding="utf-8"
    )

    for intent in ("AI 功能", "AI 助手", "智能问答", "智能体能力"):
        assert intent in skill
    assert "session.attachApp({ cli, getContext })" in skill
    assert "getContext: () =>" in operations
    assert 'command: "library"' in operations
    assert "blade library" in operations
    assert "BLADE_APP_CONTEXT_FILE" in operations


def test_frontend_skill_keeps_framework_start_paths_retryable() -> None:
    references = (
        REPO_ROOT / "builtin" / "skills" / "connect-blade-agent-frontend" / "references"
    )
    vue = (references / "vue.md").read_text(encoding="utf-8")
    react = (references / "react.md").read_text(encoding="utf-8")
    assert "script.remove()" in vue
    assert "loading = undefined" in vue
    assert "onClick={() => void start()}" in react
    assert "onClick={start}" not in react


def test_frontend_skill_requires_sandbox_login_authorization_automation() -> None:
    skill_root = REPO_ROOT / "builtin" / "skills" / "connect-blade-agent-frontend"
    skill = (skill_root / "SKILL.md").read_text(encoding="utf-8")
    operations = (skill_root / "references" / "operations.md").read_text(
        encoding="utf-8"
    )
    docs = "\n".join(
        path.read_text(encoding="utf-8") for path in skill_root.rglob("*.md")
    )

    assert "登录必须由用户点击触发" not in docs
    assert "不要停下来要求用户手动授权" in skill
    assert "chrome tabs" in operations
    assert "/api/auth/sdk/authorize" in operations
    assert "允许替用户点击“允许并连接”" in operations
    assert "SDK 还在加载" in operations


def test_frontend_skill_uses_platform_agent_url_and_exposes_editable_ba_url() -> None:
    skill_root = REPO_ROOT / "builtin" / "skills" / "connect-blade-agent-frontend"
    skill = (skill_root / "SKILL.md").read_text(encoding="utf-8")
    operations = (skill_root / "references" / "operations.md").read_text(
        encoding="utf-8"
    )
    references = [
        (skill_root / "references" / name).read_text(encoding="utf-8")
        for name in ("html.md", "react.md", "vue.md")
    ]

    assert "整体提示词" in skill
    assert "<platform-services>" in skill
    assert "浏览器公开的 `agent`" in skill
    assert "当前请求 origin" in skill
    assert "不要固定拼接 `8020`" in skill
    assert "不要用 `location.hostname`" in skill
    assert "Blade Agent 服务地址" in skill
    assert "允许用户修改" in skill
    assert "稳定应用 ID" in skill

    assert "localStorage" in operations
    assert "location.reload()" in operations
    assert "恢复默认" in operations
    assert "DEFAULT_BA_URL" in operations
    assert "baUrlLoadError" in operations
    assert "浏览器存储异常以及损坏或过期的覆盖值" in operations

    for reference in references:
        assert "DEFAULT_BA_URL" in reference
        assert "http://127.0.0.1:8020" not in reference
        assert "http://192.168.130.22:8020" not in reference
        assert "url.hostname = location.hostname" not in reference

    html, react, vue = references
    assert 'id="agent-error"' in html
    assert "baUrl, baUrlLoadError, client, resetBaUrl, saveBaUrl" in react
    assert "baUrl, baUrlLoadError, client" in vue
    for reference in references:
        assert "loadBaUrl" in reference
        assert "已忽略无效的已保存地址" in reference
        assert "Blade Agent 服务地址未配置" in reference
        assert 'fallback = ""' in reference
        assert '"host.docker.internal"' in reference
        assert "浏览器存储不可用" in reference
        assert "blade-app:resume-assistant:ba-url" in reference
        assert '"blade-app:ba-url"' not in reference
    assert "export let client: BladeClient | null = null" in react
    assert "export let client: BladeClient | null = null" in vue
    assert "clientError = error instanceof Error" in react
    assert "clientError = error instanceof Error" in vue
    assert "ready: baUrl ? new Promise" in html
