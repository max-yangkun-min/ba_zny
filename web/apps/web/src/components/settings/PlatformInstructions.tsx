import { copyToClipboard } from "@/lib/utils"
import { Button } from "@blade-hq/ui/composites/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { Check, Copy, Download } from "lucide-react"
import { useState } from "react"
import { OptionSelect } from "./OptionSelect"
import { CODE_BLOCK_STYLE } from "./runtime-shared"

// 「添加电脑」里的安装说明：平台选择、按安装方式分的命令页签、常用命令速查。

type OsTab = "macOS" | "Linux" | "Windows"

let _cachedArch: string | null = null

function detectArch(): string {
  if (_cachedArch) return _cachedArch
  // Chrome 93+ 支持 userAgentData.getHighEntropyValues，能拿到真实架构
  // 但它是异步的，这里先用同步 fallback，异步结果回来后更新缓存
  const uad = (navigator as { userAgentData?: { architecture?: string } }).userAgentData
  if (uad?.architecture) {
    _cachedArch = uad.architecture === "arm" ? "arm64" : "amd64"
    return _cachedArch
  }
  // fallback: UA 字符串判断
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
    // ignore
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
  // Windows 不允许写正在运行的 exe：重装时直接覆盖会报「文件被另一个程序占用」。
  // 先下到 .new，把正在跑的那个改名挪到 .old（改名允许，进程照跑），再把 .new 移到位。
  // 服务端的一键安装脚本（routes/daemon.py 的 install_script）和 blade 自升级的
  // upgrade_windows.go swapBinary() 是同一套动作，三处要一起改。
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
  /** 装好之后的启动命令。手动下载那栏要用它收尾。 */
  run: string
}) {
  const [method, setMethod] = useState<InstallMethod>("curl")
  const isDownload = method === "download"
  // download 这一栏给的是文件不是命令，下面的命令框对它没有意义。
  const content = isDownload
    ? ""
    : method === "manual"
      ? manual
      // 注释说清这一条做了什么：命令很长，光看看不出它会一路装到启动。
      // sh 和 PowerShell 的行注释都是 #，两个平台通用。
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
      {/* 平台在上面的下拉里选，这里再报一次：命令是长的，复制之前得能确认装的是哪个 */}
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
      {/* 各页签共用下面这一块，只按当前方式换内容，所以只渲染当前值的面板 */}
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
            {/* 安装脚本会自己解隔离；手动下载的没人做这件事，不说用户会卡在这里 */}
            {os === "macOS"
              ? "下载后放进 PATH 并加可执行权限；macOS 首次运行会拦截，需要执行 xattr -d com.apple.quarantine <文件>。"
              : os === "Windows"
                ? "下载后放进 PATH 即可；首次运行 SmartScreen 可能拦截，选择「仍要运行」。已经装过并且正在运行时，覆盖会提示文件被占用——先在上面的电脑列表里停止它，或改用一键安装（会自动替换）。"
                : "下载后放进 PATH 并执行 chmod +x。"}
          </div>
          {/* 光下载下来还不算装好，最后这条才是让它连上后端的那一步。
              复用 getInstructions 里的 run，别在这儿另写一份。 */}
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

/**
 * 装完之后常用的几条命令。
 *
 * 只列真实存在的命令与参数——照着这里敲不通比不写更糟。connect 用当前的后端地址
 * 和密钥填好，其余的参数写成占位符，因为 ID 要先 list 出来才知道。
 */
function CommonCommands({
  serverOrigin,
  daemonKey,
}: {
  serverOrigin: string
  daemonKey: string
}) {
  // 默认只露最常用的两条：连上、看状态。装完当下就需要这两个，其余的等出问题
  // 或者要换版本时才用得上，一次全铺开反而看不清重点。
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
      {/* 所有命令放一个框：它们是一份速查表，逐条分块反而看不出这是同一组东西。
          注释在上、命令在下，跟在终端里写脚本的样子一致。 */}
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
          // 占位符说明也是注释，跟在最后一条命令后面，不另起一块浅色文字。
          // 三个占位符各不相同，照着 list 抄对应的那一列就行。
          <div className="mt-2 opacity-60">
            # &lt;ID&gt; 是 blade daemon list 的第一列，&lt;PID&gt; 和
            &lt;MACHINE_ID&gt; 各是同名的那一列
          </div>
        ) : null}
        {/* 展开按钮也放框里：它管的是这个框的内容，挪到外面会显得像跟整段有关 */}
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

/**
 * 安装说明：一个选择器，默认停在当前系统。
 *
 * 原来分成「当前系统」和「其他版本」两块，同样的内容写了两遍——两边都要改、
 * 容易只改一边。而且给别人装的时候，用户得先意识到"我要的不是当前系统"才会
 * 去展开另一块。合成一个之后，切换系统就是换个下拉。
 */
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
      {/* 下载链接已经移进「手动下载」那一栏，这里只剩平台选择 */}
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
        {/* 只在停在本机平台时标一下。切走之后不提示："安装电脑连接程序（linux-amd64）"
            那一行已经说清了装的是哪个平台，再补一句反而是噪音。 */}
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
