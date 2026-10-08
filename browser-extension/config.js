// Packaged defaults. Release packaging can replace this file for a target BA deployment.
export const DEFAULT_BA_URL = "http://localhost:8020";
// 构建标识由服务端打包时注入（manifest.json 内容 hash 前 8 位），只用于「更新已
// 生效」的状态展示比对，不做版本准入。本地开发默认空串。
export const EXTENSION_BUILD_ID = "";
export const EXTENSION_AUTH_CLIENT_ID = "blade-browser-extension";
export const FEATURE_FLAGS = {
  sidePanel: true,
  oauthLogin: true,
  popupFallback: true,
};
