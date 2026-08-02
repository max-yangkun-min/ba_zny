"""Build and serve dynamic Solution layout modules."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
from typing import Any, Callable

from blade_agent.host.solutions import Solution


_BUILDER_VERSION = "solution-layout-v2"


class SolutionLayoutBuildError(RuntimeError):
    """Raised when a Solution layout cannot be built."""


def _safe_solution_dir(root: Path, solution_id: str) -> Path:
    """Return ``root / solution_id`` after verifying it stays inside *root*.

    Prevents path-traversal attacks where *solution_id* contains ``..`` or
    is an absolute path.
    """
    joined = (root / solution_id).resolve()
    if not joined.is_relative_to(root.resolve()):
        raise SolutionLayoutBuildError(
            f"solution id {solution_id!r} resolves outside the build root"
        )
    return joined


@dataclass(frozen=True, slots=True)
class SolutionLayoutBuild:
    solution_id: str
    build_id: str
    build_dir: Path
    dist_dir: Path
    entry_file: Path
    export_name: str
    cached: bool
    built_at: float

    def to_manifest(self, *, asset_base: str | None = None) -> dict[str, Any]:
        base = asset_base or f"/api/solutions/{self.solution_id}/layout/assets/{self.build_id}"
        css_urls = [
            f"{base}/{path.relative_to(self.dist_dir).as_posix()}"
            for path in sorted(self.dist_dir.rglob("*.css"))
            if path.is_file()
        ]
        return {
            "solution_id": self.solution_id,
            "build_id": self.build_id,
            "entry_url": f"{base}/{self.entry_file.relative_to(self.dist_dir).as_posix()}",
            "export_name": self.export_name,
            "css_urls": css_urls,
            "cached": self.cached,
            "built_at": self.built_at,
        }


def solution_has_layout(solution: Solution) -> bool:
    if not getattr(solution, "source_dir", None):
        return False
    return _layout_dir(solution).is_dir() and (_layout_dir(solution) / "index.ts").is_file()


BuildLogCallback = Callable[[str, str], None]


def build_solution_layout(
    solution: Solution,
    *,
    force: bool = False,
    log: BuildLogCallback | None = None,
) -> SolutionLayoutBuild:
    layout_dir = _layout_dir(solution)
    if not solution_has_layout(solution):
        raise SolutionLayoutBuildError(f"solution {solution.id!r} does not define a layout directory")

    build_id = _hash_layout_dir(layout_dir)
    build_root = _safe_solution_dir(_build_root(), solution.id) / build_id
    src_dir = build_root / "src"
    dist_dir = build_root / "dist"
    metadata_path = build_root / "build.json"
    entry_file = dist_dir / "index.js"

    cached_build = _load_cached_layout_build(
        solution,
        layout_dir=layout_dir,
        build_id=build_id,
        build_root=build_root,
    )
    if not force and cached_build is not None:
        _emit_log(log, "info", "业务界面已编译，使用缓存。")
        return cached_build

    _emit_log(log, "info", "准备业务界面构建目录。")
    if force and build_root.exists():
        shutil.rmtree(build_root)
    build_root.mkdir(parents=True, exist_ok=True)
    if src_dir.exists():
        shutil.rmtree(src_dir)
    shutil.copytree(
        layout_dir,
        src_dir,
        ignore=shutil.ignore_patterns("node_modules", "dist", ".blade", ".turbo", ".vite"),
    )
    _write_vite_config(src_dir)
    _write_shared_shims(src_dir)
    _run_build(src_dir, log=log)

    if not entry_file.is_file():
        raise SolutionLayoutBuildError(f"layout build did not produce expected entry: {entry_file}")

    built_at = time.time()
    metadata_path.write_text(
        json.dumps(
            {
                "solution_id": solution.id,
                "build_id": build_id,
                "built_at": built_at,
                "entry": "index.js",
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    _emit_log(log, "info", "业务界面编译完成。")
    return SolutionLayoutBuild(
        solution_id=solution.id,
        build_id=build_id,
        build_dir=build_root,
        dist_dir=dist_dir,
        entry_file=entry_file,
        export_name=_read_export_name(src_dir),
        cached=False,
        built_at=built_at,
    )


def get_cached_solution_layout(solution: Solution) -> SolutionLayoutBuild | None:
    """Return an existing layout build without starting a build or writing files."""
    if not solution_has_layout(solution):
        raise SolutionLayoutBuildError(f"solution {solution.id!r} does not define a layout directory")
    layout_dir = _layout_dir(solution)
    build_id = _hash_layout_dir(layout_dir)
    build_root = _safe_solution_dir(_build_root(), solution.id) / build_id
    return _load_cached_layout_build(
        solution,
        layout_dir=layout_dir,
        build_id=build_id,
        build_root=build_root,
    )


def _load_cached_layout_build(
    solution: Solution,
    *,
    layout_dir: Path,
    build_id: str,
    build_root: Path,
) -> SolutionLayoutBuild | None:
    dist_dir = build_root / "dist"
    entry_file = dist_dir / "index.js"
    metadata_path = build_root / "build.json"
    if not entry_file.is_file() or not metadata_path.is_file():
        return None
    return SolutionLayoutBuild(
        solution_id=solution.id,
        build_id=build_id,
        build_dir=build_root,
        dist_dir=dist_dir,
        entry_file=entry_file,
        export_name=_read_export_name(layout_dir),
        cached=True,
        built_at=_metadata_built_at(metadata_path),
    )


def resolve_layout_asset(solution: Solution, build_id: str, file_path: str) -> Path:
    if not build_id or "/" in build_id or "\\" in build_id:
        raise SolutionLayoutBuildError("invalid layout build id")
    dist_dir = _safe_solution_dir(_build_root(), solution.id) / build_id / "dist"
    candidate = Path(file_path)
    if candidate.is_absolute():
        raise SolutionLayoutBuildError("layout asset path must be relative")
    resolved = (dist_dir / candidate).resolve()
    try:
        resolved.relative_to(dist_dir.resolve())
    except ValueError as exc:
        raise SolutionLayoutBuildError("layout asset path must stay within the build") from exc
    if not resolved.is_file():
        raise FileNotFoundError(file_path)
    return resolved


def _layout_dir(solution: Solution) -> Path:
    return solution.source_dir / "layout"


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def _build_root() -> Path:
    configured = os.environ.get("SOLUTION_LAYOUT_BUILD_ROOT")
    if configured:
        return Path(configured).expanduser().resolve()
    return (_repo_root() / "workspace" / ".solution-layout-builds").resolve()


def _hash_layout_dir(layout_dir: Path) -> str:
    digest = hashlib.sha256()
    digest.update(_BUILDER_VERSION.encode("utf-8"))
    digest.update(b"\0")
    _hash_package_dependency_spec(digest, layout_dir / "package.json")
    for path in sorted(layout_dir.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(layout_dir)
        if any(part in {"node_modules", "dist", ".blade", ".vite", ".turbo"} for part in rel.parts):
            continue
        digest.update(rel.as_posix().encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()[:20]


def _hash_package_dependency_spec(digest: Any, package_path: Path) -> None:
    if not package_path.is_file():
        return
    try:
        package_data = json.loads(package_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return
    dependency_spec = {
        key: package_data.get(key) or {}
        for key in ("dependencies", "peerDependencies", "devDependencies", "optionalDependencies")
    }
    digest.update(json.dumps(dependency_spec, ensure_ascii=False, sort_keys=True).encode("utf-8"))
    digest.update(b"\0")


def _metadata_built_at(metadata_path: Path) -> float:
    try:
        data = json.loads(metadata_path.read_text(encoding="utf-8"))
        return float(data.get("built_at") or metadata_path.stat().st_mtime)
    except Exception:
        return metadata_path.stat().st_mtime


def _read_export_name(layout_dir: Path) -> str:
    # V1 固定导出名。保留函数边界，后续可解析 layoutManifest。
    return "SolutionLayout"


def _emit_log(log: BuildLogCallback | None, level: str, message: str) -> None:
    if log is not None:
        log(level, message)


def _write_vite_config(src_dir: Path) -> None:
    (src_dir / "vite.config.mjs").write_text(
        """
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: "react/jsx-runtime", replacement: resolve(here, "__blade_shared__/react-jsx-runtime.ts") },
      { find: "react", replacement: resolve(here, "__blade_shared__/react.ts") },
      { find: "@blade-hq/agent-kit/react", replacement: resolve(here, "__blade_shared__/agent-kit-react.ts") },
    ],
  },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    cssCodeSplit: true,
    lib: {
      entry: resolve(here, "index.ts"),
      formats: ["es"],
      fileName: () => "index.js",
    },
    rollupOptions: {
      output: {
        assetFileNames: "assets/[name]-[hash][extname]",
        chunkFileNames: "assets/[name]-[hash].js",
      },
    },
  },
})
""".lstrip(),
        encoding="utf-8",
    )


def _write_shared_shims(src_dir: Path) -> None:
    shared_dir = src_dir / "__blade_shared__"
    shared_dir.mkdir(parents=True, exist_ok=True)
    (shared_dir / "react.ts").write_text(
        """
const shared = globalThis.__BLADE_LAYOUT_SHARED__
if (!shared?.React) {
  throw new Error("Blade layout shared React runtime is not initialized")
}

const React = shared.React
export const Children = React.Children
export const Component = React.Component
export const Fragment = React.Fragment
export const Profiler = React.Profiler
export const PureComponent = React.PureComponent
export const StrictMode = React.StrictMode
export const Suspense = React.Suspense
export const cloneElement = React.cloneElement
export const createContext = React.createContext
export const createElement = React.createElement
export const createRef = React.createRef
export const forwardRef = React.forwardRef
export const isValidElement = React.isValidElement
export const lazy = React.lazy
export const memo = React.memo
export const startTransition = React.startTransition
export const use = React.use
export const useActionState = React.useActionState
export const useCallback = React.useCallback
export const useContext = React.useContext
export const useDebugValue = React.useDebugValue
export const useDeferredValue = React.useDeferredValue
export const useEffect = React.useEffect
export const useId = React.useId
export const useImperativeHandle = React.useImperativeHandle
export const useInsertionEffect = React.useInsertionEffect
export const useLayoutEffect = React.useLayoutEffect
export const useMemo = React.useMemo
export const useOptimistic = React.useOptimistic
export const useReducer = React.useReducer
export const useRef = React.useRef
export const useState = React.useState
export const useSyncExternalStore = React.useSyncExternalStore
export const useTransition = React.useTransition
export default React
""".lstrip(),
        encoding="utf-8",
    )
    (shared_dir / "react-jsx-runtime.ts").write_text(
        """
const shared = globalThis.__BLADE_LAYOUT_SHARED__
if (!shared?.ReactJsxRuntime) {
  throw new Error("Blade layout shared JSX runtime is not initialized")
}

export const Fragment = shared.ReactJsxRuntime.Fragment
export const jsx = shared.ReactJsxRuntime.jsx
export const jsxs = shared.ReactJsxRuntime.jsxs
export const jsxDEV = shared.ReactJsxRuntime.jsxDEV
""".lstrip(),
        encoding="utf-8",
    )
    (shared_dir / "agent-kit-react.ts").write_text(
        """
const shared = globalThis.__BLADE_LAYOUT_SHARED__
if (!shared?.AgentKitReact) {
  throw new Error("Blade layout shared agent-kit runtime is not initialized")
}

const kit = shared.AgentKitReact

// ── API ──
export const apiFetch = kit.apiFetch
export const apiFetchResponse = kit.apiFetchResponse
export const apiFetchText = kit.apiFetchText
export const getAuthedUrl = kit.getAuthedUrl
export const getBaseUrl = kit.getBaseUrl
export const uploadFiles = kit.uploadFiles

// ── API namespaces ──
export const sessionsApi = kit.sessionsApi
export const skillsApi = kit.skillsApi
export const solutionsApi = kit.solutionsApi
export const memoriesApi = kit.memoriesApi
export const modelsApi = kit.modelsApi
export const authApi = kit.authApi

// ── Socket ──
export const agentSocket = kit.agentSocket
export const getSocket = kit.getSocket

// ── Components ──
export const ChatView = kit.ChatView
export const ChatInput = kit.ChatInput
export const MessageList = kit.MessageList
export const MarkdownContent = kit.MarkdownContent
export const SkillStatusBar = kit.SkillStatusBar
export const ModelSelector = kit.ModelSelector
export const ResourceIframe = kit.ResourceIframe
export const CardCodeBlock = kit.CardCodeBlock
export const VoiceWaveform = kit.VoiceWaveform

// ── Hooks ──
export const useChat = kit.useChat
export const useSession = kit.useSession
export const useSkills = kit.useSkills
export const useBackgroundTasks = kit.useBackgroundTasks
export const useCheckSolutionFile = kit.useCheckSolutionFile
export const useCheckSkillFile = kit.useCheckSkillFile
export const useModelConfig = kit.useModelConfig
export const usePreferredModel = kit.usePreferredModel
export const useResolvedModel = kit.useResolvedModel
export const useHighlightedCodeHtml = kit.useHighlightedCodeHtml
export const useCardContext = kit.useCardContext
export const useCardState = kit.useCardState
export const useAgents = kit.useAgents
export const useDataSources = kit.useDataSources
export const useKnowledgeBases = kit.useKnowledgeBases
export const useToolProviders = kit.useToolProviders
export const useInputHistory = kit.useInputHistory
export const useVoiceInput = kit.useVoiceInput

// ── Stores ──
export const useAuthStore = kit.useAuthStore
export const useChatStore = kit.useChatStore
export const useSessionStore = kit.useSessionStore
export const useConnectionStore = kit.useConnectionStore
export const useRuntimeStore = kit.useRuntimeStore
export const useRuntimeFeaturesStore = kit.useRuntimeFeaturesStore
export const useTaskStore = kit.useTaskStore
export const useUiStore = kit.useUiStore
export const useUiBridgeStore = kit.useUiBridgeStore
export const useBackgroundStore = kit.useBackgroundStore
export const useCardStateStore = kit.useCardStateStore
export const invalidateHomeSidebarSessions = kit.invalidateHomeSidebarSessions
export const resolveEffectiveTheme = kit.resolveEffectiveTheme

// ── Schemas / Enums ──
export const SessionInfo = kit.SessionInfo
export const SessionStatus = kit.SessionStatus
export const LayoutType = kit.LayoutType
export const Task = kit.Task
export const TaskStatus = kit.TaskStatus

// ── Utilities ──
export const cn = kit.cn
export const copyToClipboard = kit.copyToClipboard
export const buildMessageContent = kit.buildMessageContent
export const getTextContent = kit.getTextContent
export const groupMessagesByLoop = kit.groupMessagesByLoop
export const getCodeLanguageFromFilename = kit.getCodeLanguageFromFilename
export const normalizeCodeLanguage = kit.normalizeCodeLanguage
export const isInsideIframe = kit.isInsideIframe
export const postToParent = kit.postToParent
export const subscribeBladeBridge = kit.subscribeBladeBridge
export const dispatchBladeBridge = kit.dispatchBladeBridge
export const formatFileSize = kit.formatFileSize
export const cardRegistry = kit.cardRegistry
export const CardJSON = kit.CardJSON
export const CardContext = kit.CardContext
export const skillDisplayName = kit.skillDisplayName
""".lstrip(),
        encoding="utf-8",
    )


def _run_build(src_dir: Path, *, log: BuildLogCallback | None = None) -> None:
    install_cmd = ["pnpm", "install", "--ignore-scripts", "--frozen-lockfile=false"]
    build_cmd = ["pnpm", "exec", "vite", "build", "--config", "vite.config.mjs"]
    env = os.environ.copy()
    env.setdefault("CI", "1")
    for cmd in (install_cmd, build_cmd):
        _emit_log(log, "info", f"执行：{' '.join(cmd)}")
        try:
            process = subprocess.Popen(
                cmd,
                cwd=src_dir,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
            )
        except FileNotFoundError as exc:
            raise SolutionLayoutBuildError(f"required command not found: {cmd[0]}") from exc

        output_lines: list[str] = []
        start = time.monotonic()
        assert process.stdout is not None
        while True:
            if time.monotonic() - start > 180:
                process.kill()
                raise SolutionLayoutBuildError(f"layout build timed out while running: {' '.join(cmd)}")
            line = process.stdout.readline()
            if line:
                cleaned = line.rstrip()
                if cleaned:
                    output_lines.append(cleaned)
                    _emit_log(log, "info", cleaned)
                continue
            if process.poll() is not None:
                break
            time.sleep(0.05)

        return_code = process.wait()
        if return_code != 0:
            detail = "\n".join(output_lines)
            raise SolutionLayoutBuildError(
                f"layout build command failed ({' '.join(cmd)}):\n{detail[-4000:]}"
            )
