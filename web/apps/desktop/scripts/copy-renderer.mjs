import { copyFileSync, mkdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * 把本地页面（settings.html / offline.html）和图标原样拷到 dist/renderer/。
 * tsc 只编译 src/{main,preload}，本地页面是纯 HTML，不需要构建。
 *
 * 图标也要一并拷进 dist/renderer/assets/：打包只收 dist/**，主进程的托盘/窗口
 * 图标必须落在随包目录里，源码目录 assets/ 不会进安装包。
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const out = join(root, "dist", "renderer")
mkdirSync(out, { recursive: true })

for (const page of ["settings.html", "offline.html"]) {
  copyFileSync(join(root, "renderer", page), join(out, page))
}

const iconOut = join(out, "assets")
mkdirSync(iconOut, { recursive: true })
copyFileSync(join(root, "assets", "icon.png"), join(iconOut, "icon.png"))

// eslint-disable-next-line no-console
console.log("desktop renderer: copied")
