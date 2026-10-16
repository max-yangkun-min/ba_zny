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
  accessibleName: safe((el) => computeAccessibleName(el) || "", ""),
  accessibleDescription: safe((el) => computeAccessibleDescription(el) || "", ""),
  role: safe((el) => getRole(el) || "", ""),
  isDisabled: safe((el) => Boolean(isDisabled(el)), false),
  roleSupportsProp: (role, prop) => {
    try {
      const def = ariaRoles.get(role);
      return Boolean(def && def.props && prop in def.props);
    } catch {
      return false;
    }
  },
};
