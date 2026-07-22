// 规范级 ARIA 语义引擎（需求 6，主措施）。
// 本地 bundle dom-accessibility-api（accessible name/description/role/state）+ aria-query（role 属性表），
// 作为 content script 在 accessibility-tree.js 之前注入，挂到 isolated world 全局 __bladeAria。
// 同扩展的多个 content script 在同一 frame 共享 isolated world 全局，故 accessibility-tree 可直接读取。
// 离线约束：构建期打包成本地 IIFE（vite lib），运行时无任何 CDN / 联网依赖（需求 6.4）。
import {
  computeAccessibleDescription,
  computeAccessibleName,
  getRole,
  isDisabled,
} from "dom-accessibility-api";
import { roles as ariaRoles } from "aria-query";

const safe = (fn, fallback) => (el) => {
  try {
    return fn(el);
  } catch {
    return fallback;
  }
};

globalThis.__bladeAria = {
  version: 1,
  // 规范级可访问名（覆盖 aria-labelledby/describedby、label、alt、title 等，需求 6.1）
  accessibleName: safe((el) => computeAccessibleName(el) || "", ""),
  accessibleDescription: safe((el) => computeAccessibleDescription(el) || "", ""),
  // 显式/隐式 ARIA 角色（slider→slider、input[type]→对应角色等，覆盖 role 映射盲区，需求 6.1/6.10）
  role: safe((el) => getRole(el) || "", ""),
  isDisabled: safe((el) => Boolean(isDisabled(el)), false),
  // 某 role 是否支持某 aria 状态属性（决定 checked/expanded/readonly 等是否作为该控件状态入快照）
  roleSupportsProp: (role, prop) => {
    try {
      const def = ariaRoles.get(role);
      return Boolean(def && def.props && prop in def.props);
    } catch {
      return false;
    }
  },
};
