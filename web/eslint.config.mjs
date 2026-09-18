import compat from "eslint-plugin-compat"
import tseslint from "typescript-eslint"

/**
 * Chrome >= 103 兼容性检查。
 * 1) eslint-plugin-compat: 基于 MDN 数据自动检测（覆盖约 6000+ API）
 * 2) no-restricted-syntax: 手动禁止 eslint-plugin-compat 未覆盖的已知不兼容 API
 *    新增条目时附注最低 Chrome 版本，方便日后调整 browserslist 时清理
 */
export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/dist-legacy/**",
      "**/dist-embed/**",
      // gen-types.mjs 生成文件自带 eslint-disable 头，避免 unused-directive 告警
      "packages/agent-client/src/types/**",
      "e2e-sdk/fixtures/**",
      "apps/web/public/sdk/**",
    ],
  },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [tseslint.configs.base],
    plugins: { compat },
    rules: {
      "compat/compat": "error",
      "no-restricted-syntax": [
        "error",
        // Popover API: Chrome 114+
        {
          selector: "MemberExpression[property.name='showPopover']",
          message: "HTMLElement.showPopover() requires Chrome 114+. Use state-driven visibility instead.",
        },
        {
          selector: "MemberExpression[property.name='hidePopover']",
          message: "HTMLElement.hidePopover() requires Chrome 114+. Use state-driven visibility instead.",
        },
        {
          selector: "MemberExpression[property.name='togglePopover']",
          message: "HTMLElement.togglePopover() requires Chrome 114+. Use state-driven visibility instead.",
        },
        {
          selector: "JSXAttribute[name.name='popover']",
          message: "HTML popover attribute requires Chrome 114+. Use state-driven visibility instead.",
        },
      ],
    },
  },
)
