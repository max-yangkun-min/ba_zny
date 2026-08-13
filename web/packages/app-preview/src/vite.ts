import type { Plugin } from "vite"

export interface BladeAppPreviewOptions {
  parentOrigin?: string
  workspaceRoot?: string
}

const VIRTUAL_MODULE_ID = "virtual:blade-app-preview"
const RESOLVED_VIRTUAL_MODULE_ID = `\0${VIRTUAL_MODULE_ID}`

export const bladeAppPreview = (options: BladeAppPreviewOptions = {}): Plugin => {
  let viteRoot = ""
  let workspaceRoot = ""

  return {
    name: "blade-app-preview",
    enforce: "pre",
    configResolved(config) {
      viteRoot = config.root
      workspaceRoot = options.workspaceRoot
        ? options.workspaceRoot.startsWith("/") || /^[A-Za-z]:[\\/]/.test(options.workspaceRoot)
          ? options.workspaceRoot
          : `${config.root}/${options.workspaceRoot}`
        : config.root
    },
    resolveId(id) {
      if (id === VIRTUAL_MODULE_ID) return RESOLVED_VIRTUAL_MODULE_ID
    },
    load(id) {
      if (id !== RESOLVED_VIRTUAL_MODULE_ID) return
      return [
        'import { installPreviewRuntime } from "@blade-hq/app-preview/browser";',
        `installPreviewRuntime(${JSON.stringify({
          parentOrigin: options.parentOrigin,
          viteRoot,
          workspaceRoot,
        })});`,
      ].join("\n")
    },
    transformIndexHtml: {
      order: "pre",
      handler() {
        return [
          {
            tag: "script",
            attrs: { type: "module" },
            children: `import ${JSON.stringify(VIRTUAL_MODULE_ID)}`,
            injectTo: "head",
          },
        ]
      },
    },
  }
}
