from pathlib import Path

from blade_agent.host.solutions.manifest import load_manifest, load_role_manifest


SOLUTION_ROOT = (
    Path(__file__).parents[1]
    / "builtin-skills"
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


def test_only_release_builds_offline_sdk_packages() -> None:
    development_dockerfile = (REPO_ROOT / "cicd" / "Dockerfile").read_text(
        encoding="utf-8"
    )
    release_workflow = (
        REPO_ROOT / ".github" / "workflows" / "app-image-release.yml"
    ).read_text(encoding="utf-8")
    assert "build-sdk-static-packages.mjs" not in development_dockerfile
    assert "BLADE_SDK_VERSION: ${{ needs.prepare.outputs.package_version }}" in release_workflow
    assert "PACKAGE_VERSION: ${{ needs.prepare.outputs.package_version }}" in release_workflow


def test_old_version_hotfix_release_only_builds_images() -> None:
    release_workflow = (
        REPO_ROOT / ".github" / "workflows" / "app-image-release.yml"
    ).read_text(encoding="utf-8")

    assert "-hotfix[.](0|[1-9][0-9]*)" in release_workflow
    assert "Build web dist for hotfix" in release_workflow
    assert (
        "needs.prepare.outputs.is_hotfix != 'true'\n"
        "    runs-on: ubuntu-latest"
    ) in release_workflow
    assert "!contains(github.event.release.tag_name, '-hotfix.')" in release_workflow


def test_frontend_skill_uses_the_public_file_count_api() -> None:
    skill_root = REPO_ROOT / "builtin-skills" / "connect-blade-agent-frontend"
    docs = "\n".join(
        path.read_text(encoding="utf-8") for path in skill_root.rglob("*.md")
    )
    assert "session.countFiles()" in docs
    assert ".files.list()" not in docs


def test_frontend_skill_routes_ai_intents_to_app_context_and_business_cli() -> None:
    skill_root = REPO_ROOT / "builtin-skills" / "connect-blade-agent-frontend"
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
        REPO_ROOT / "builtin-skills" / "connect-blade-agent-frontend" / "references"
    )
    vue = (references / "vue.md").read_text(encoding="utf-8")
    react = (references / "react.md").read_text(encoding="utf-8")
    assert "script.remove()" in vue
    assert "loading = undefined" in vue
    assert "onClick={() => void start()}" in react
    assert "onClick={start}" not in react
