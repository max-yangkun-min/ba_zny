import { copyToClipboard } from "@/lib/utils"
import { Button } from "@blade-hq/ui/composites/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { Check, Copy, Download } from "lucide-react"
import { useState } from "react"
import { OptionSelect } from "./OptionSelect"
import { CODE_BLOCK_STYLE } from "./runtime-shared"


type OsTab = "macOS" | "Linux" | "Windows"

let _cachedArch: string | null = null

function detectArch(): string {
  if (_cachedArch) return _cachedArch
  const uad = (navigator as { userAgentData?: { architecture?: string } }).userAgentData
  if (uad?.architecture) {
    _cachedArch = uad.architecture === "arm" ? "arm64" : "amd64"
    return _cachedArch
  }
  const ua = navigator.userAgent.toLowerCase()
  if (ua.includes("arm64") || ua.includes("aarch64")) {
    _cachedArch = "arm64"
    return "arm64"
  }
  // macOS Chrome 在 Apple Silicon 上 UA 写 "Intel Mac OS X"，无法区分
  // 用 GL_RENDERER 检测：Apple GPU = arm64
  try {
    const canvas = document.createElement("canvas")
    const gl = canvas.getContext("webgl")
    if (gl) {
      const debugInfo = gl.getExtension("WEBGL_debug_renderer_info")
      if (debugInfo) {
        const renderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) as string
        if (renderer && /apple m\d|apple gpu/i.test(renderer)) {
          _cachedArch = "arm64"
          return "arm64"
        }
      }
    }
  } catch {
  }
  _cachedArch = "amd64"
  return "amd64"
}

function platformForOs(os: OsTab, arch = detectArch()): string {
  switch (os) {
    case "macOS":
      return `darwin-${arch}`
    case "Linux":
      return `linux-${arch}`
    case "Windows":
      return `windows-${arch}`
  }
}

function getInstructions(os: OsTab, serverOrigin: string, key: string, arch = detectArch()) {
  const platform = platformForOs(os, arch)
  const binaryName = os === "Windows" ? "blade.exe" : "blade"
  const downloadUrl = `${serverOrigin}/api/daemon/download/${platform}`
  const downloadCmd = os === "Windows"
    ? `$dir = Join-Path $HOME '.local\\bin'; New-Item -ItemType Directory -Force $dir | Out-Null; $target = Join-Path $dir '${binaryName}'; Remove-Item \"$target.old\" -Force -ErrorAction SilentlyContinue; Invoke-WebRequest -Uri '${downloadUrl}' -OutFile \"$target.new\"; if (Test-Path $target) { Move-Item $target \"$target.old\" -Force -ErrorAction Stop }; Move-Item \"$target.new\" $target -Force; $userPath = [Environment]::GetEnvironmentVariable('Path', 'User'); if (-not (($userPath -split ';') -contains $dir)) { [Environment]::SetEnvironmentVariable('Path', (($dir, $userPath) -join ';'), 'User') }; $env:Path = \"$dir;$env:Path\"`
    : `mkdir -p "$HOME/.local/bin" && curl -L ${downloadUrl} -o "$HOME/.local/bin/${binaryName}.tmp" && chmod +x "$HOME/.local/bin/${binaryName}.tmp" && mv -f "$HOME/.local/bin/${binaryName}.tmp" "$HOME/.local/bin/${binaryName}"`
  const runCmd = os === "Windows"
    ? `blade.exe daemon connect --backend ${serverOrigin} --key ${key} -d`
    : `blade daemon connect --backend ${serverOrigin} --key ${key} -d`

  switch (os) {
    case "macOS":
      return {
        setup: [
          "# 下载blade运行时",
          downloadCmd,
          "# 解除macOS隔离",
          "xattr -d com.apple.quarantine \"$HOME/.local/bin/blade.tmp\" 2>/dev/null || true",
          "# 添加执行权限",
          "chmod +x \"$HOME/.local/bin/blade.tmp\"",
          "mv -f \"$HOME/.local/bin/blade.tmp\" \"$HOME/.local/bin/blade\"",
          "# 加入用户 PATH",
          "grep -qxF 'export PATH=\"$HOME/.local/bin:$PATH\"' \"$HOME/.profile\" 2>/dev/null || echo 'export PATH=\"$HOME/.local/bin:$PATH\"' >> \"$HOME/.profile\"",
          "export PATH=\"$HOME/.local/bin:$PATH\"",
        ],
        run: runCmd,
      }
    case "Linux":
      return {
        setup: [
          "# 下载blade运行时",
          downloadCmd,
          "# 添加执行权限",
          "chmod +x \"$HOME/.local/bin/blade.tmp\"",
          "mv -f \"$HOME/.local/bin/blade.tmp\" \"$HOME/.local/bin/blade\"",
          "# 加入用户 PATH",
          "grep -qxF 'export PATH=\"$HOME/.local/bin:$PATH\"' \"$HOME/.profile\" 2>/dev/null || echo 'export PATH=\"$HOME/.local/bin:$PATH\"' >> \"$HOME/.profile\"",
          "export PATH=\"$HOME/.local/bin:$PATH\"",
        ],
        run: runCmd,
      }
    case "Windows":
      return {
        setup: [
          "# 下载并加入用户 PATH",
          downloadCmd,
        ],
        run: runCmd,
      }
  }
}

type InstallMethod = "curl" | "wget" | "manual" | "download"

function installScriptUrl(serverOrigin: string, platform: string, fetch: "curl" | "wget") {
  return `${serverOrigin}/api/daemon/install-script/${platform}?fetch=${fetch}`
}

function onlineInstallCommand(
  os: OsTab,
  serverOrigin: string,
  key: string,
  platform: string,
  fetch: "curl" | "wget",
) {
  const url = installScriptUrl(serverOrigin, platform, fetch)
  if (os === "Windows") {
    const source = fetch === "curl"
      ? `(curl.exe -fsSL '${url}')`
      : `(Invoke-WebRequest -UseBasicParsing '${url}').Content`
    return `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create(${source})) -Backend '${serverOrigin}' -Key '${key}'"`
  }
  const downloader = fetch === "curl" ? "curl -fsSL" : "wget -qO-"
  return `${downloader} '${url}' | sh -s -- '${serverOrigin}' '${key}'`
}

function InstallCommandTabs({
  os,
  serverOrigin,
  daemonKey,
  platform,
  manual,
  run,
}: {
  os: OsTab
  serverOrigin: string
  daemonKey: string
  platform: string
  manual: string
  run: string
}) {
  const [method, setMethod] = useState<InstallMethod>("curl")
  const isDownload = method === "download"
  const content = isDownload
    ? ""
    : method === "manual"
      ? manual
      : `# 一键下载安装启动\n${onlineInstallCommand(os, serverOrigin, daemonKey, platform, method)}`
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    if (await copyToClipboard(content)) setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <Tabs
      value={method}
      onValueChange={(value) => setMethod(value as InstallMethod)}
      className="space-y-2"
    >
      <div className="text-[11px] text-muted-foreground">
        安装电脑连接程序（{platform}）
      </div>
      <TabsList aria-label="安装方式" className="flex items-center gap-1">
        {(["curl", "wget", "manual", "download"] as InstallMethod[]).map((item) => (
          <TabsTrigger
            key={item}
            value={item}
            className={`rounded-md px-2 py-1 text-[11px] ${method === item
              ? "bg-primary font-medium text-primary-foreground"
              : "text-muted-foreground hover:bg-muted"
            }`}
          >
            {item === "manual"
              ? "手动执行"
              : item === "download"
                ? "手动下载"
                : `via ${item}`}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={method}>
      {isDownload ? (
        <div className="space-y-1.5 rounded-lg bg-muted px-3 py-2">
          <a
            href={`/api/daemon/download/${platform}`}
            download
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-[11px] font-medium text-primary-foreground hover:opacity-90"
          >
            <Download size={12} />
            下载电脑连接程序（{platform}）
          </a>
          <div className="text-[11px] text-muted-foreground">
            {os === "macOS"
              ? "下载后放进 PATH 并加可执行权限；macOS 首次运行会拦截，需要执行 xattr -d com.apple.quarantine <文件>。"
              : os === "Windows"
                ? "下载后放进 PATH 即可；首次运行 SmartScreen 可能拦截，选择「仍要运行」。已经装过并且正在运行时，覆盖会提示文件被占用——先在上面的电脑列表里停止它，或改用一键安装（会自动替换）。"
                : "下载后放进 PATH 并执行 chmod +x。"}
          </div>
          <div
            className="whitespace-pre-wrap break-all rounded-lg px-3 py-2 font-mono text-[11px] leading-5"
            style={CODE_BLOCK_STYLE}
          >
            <div className="opacity-60"># 启动</div>
            <div>{run}</div>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2">
          <div
            className="min-w-0 flex-1 whitespace-pre-wrap break-all rounded-lg px-3 py-2 font-mono text-[11px] leading-5"
            style={CODE_BLOCK_STYLE}
          >
            {content}
          </div>
          <Button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            {copied ? "已复制" : "复制"}
          </Button>
        </div>
      )}
      </TabsContent>
      <CommonCommands serverOrigin={serverOrigin} daemonKey={daemonKey} />
    </Tabs>
  )
}

function CommonCommands({
  serverOrigin,
  daemonKey,
}: {
  serverOrigin: string
  daemonKey: string
}) {
  const [expanded, setExpanded] = useState(false)

  const commands: Array<{ command: string; description: string }> = [
    {
      command: `blade daemon connect --backend ${serverOrigin} --key ${daemonKey} -d`,
      description: "连上后端并后台运行，这台电脑就能被智能体使用",
    },
    { command: "blade daemon list", description: "看有哪些连接程序、各自什么状态和版本" },
    { command: "blade daemon restart <ID>", description: "按原配置重启，更新过就换到新版本" },
    { command: "blade daemon start <ID>", description: "重新拉起一个已经停掉的" },
    { command: "blade daemon kill <PID>", description: "停掉某一个；--all 停掉全部" },
    {
      command: "blade daemon upgrade <MACHINE_ID>",
      description: "升级到服务端提供的版本，--check 只看不升",
    },
    { command: "blade daemon prune", description: "清掉已经死掉的记录" },
  ]
  const visible = expanded ? commands : commands.slice(0, 2)

  return (
    <div className="space-y-2">
      <div className="text-[11px] text-muted-foreground">常用命令</div>
      <div
        className="whitespace-pre-wrap break-all rounded-lg px-3 py-2 font-mono text-[11px] leading-5"
        style={CODE_BLOCK_STYLE}
      >
        {visible.map((item, index) => (
          <div key={item.command} className={index > 0 ? "mt-2" : undefined}>
            <div className="opacity-60"># {item.description}</div>
            <div>{item.command}</div>
          </div>
        ))}
        {expanded ? (
          <div className="mt-2 opacity-60">
            # &lt;ID&gt; 是 blade daemon list 的第一列，&lt;PID&gt; 和
            &lt;MACHINE_ID&gt; 各是同名的那一列
          </div>
        ) : null}
        <Button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="mt-2 block opacity-60 hover:opacity-100"
        >
          {expanded ? "# 收起" : `# 更多（${commands.length - visible.length}）`}
        </Button>
      </div>
    </div>
  )
}

const OS_OPTIONS: Array<{ value: OsTab; label: string }> = [
  { value: "macOS", label: "macOS" },
  { value: "Linux", label: "Linux" },
  { value: "Windows", label: "Windows" },
]

const ARCH_OPTIONS = [
  { value: "arm64", label: "arm64" },
  { value: "amd64", label: "x86_64" },
]

export function PlatformInstructions({ serverOrigin, daemonKey }: { serverOrigin: string; daemonKey: string }) {
  const detected = detectPlatform()
  const currentOs: OsTab = detected.startsWith("darwin")
    ? "macOS"
    : detected.startsWith("windows")
      ? "Windows"
      : "Linux"
  const currentArch = detectArch()

  const [selectedOs, setSelectedOs] = useState<OsTab>(currentOs)
  const [selectedArch, setSelectedArch] = useState(currentArch)

  const isCurrent = selectedOs === currentOs && selectedArch === currentArch
  const platform = platformForOs(selectedOs, selectedArch)
  const { setup, run } = getInstructions(selectedOs, serverOrigin, daemonKey, selectedArch)

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <OptionSelect
          aria-label="系统"
          value={selectedOs}
          options={OS_OPTIONS}
          onValueChange={setSelectedOs}
          className="rounded border border-border bg-card px-2 py-1 text-[11px] text-foreground outline-none dark:bg-card"
          itemClassName="text-[11px]"
        />
        <OptionSelect
          aria-label="架构"
          value={selectedArch}
          options={ARCH_OPTIONS}
          onValueChange={setSelectedArch}
          className="rounded border border-border bg-card px-2 py-1 text-[11px] text-foreground outline-none dark:bg-card"
          itemClassName="text-[11px]"
        />
        {isCurrent ? (
          <span className="text-[11px] text-muted-foreground">
            适配当前系统（{platformLabel(currentOs, currentArch)}）
          </span>
        ) : null}
      </div>
      <InstallCommandTabs
        os={selectedOs}
        serverOrigin={serverOrigin}
        daemonKey={daemonKey}
        platform={platform}
        manual={[...setup, "# 启动", run].join("\n")}
        run={run}
      />
    </div>
  )
}

function platformLabel(os: OsTab, arch = detectArch()): string {
  switch (os) {
    case "macOS": return `mac/${arch}`
    case "Linux": return `linux/${arch}`
    case "Windows": return `win/${arch}`
  }
}

function detectPlatform(): string {
  const ua = navigator.userAgent.toLowerCase()
  let os = "linux"
  if (ua.includes("mac")) os = "darwin"
  else if (ua.includes("win")) os = "windows"
  return `${os}-${detectArch()}`
}
