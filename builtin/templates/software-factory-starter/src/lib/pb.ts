import PocketBase from "pocketbase"

// 地址铁律：一律用同源 location.origin，绝不硬编码任何地址（尤其别写死宿主机/
// 局域网 IP）。开发期 Vite 会把 /api、/_ 代理到 `blade pocketbase start`
// 分配的动态端口（见 vite.config.ts）；发布后 PocketBase 自己同时托管前端
// 产物和 API，天然同源，不需要额外反向代理。
export const pb = new PocketBase(location.origin)
