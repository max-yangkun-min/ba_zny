# PocketBase REST 与鉴权

PocketBase **没有 openapi.json，也没有 /docs/Swagger**。API 是"每张表一套固定 REST"，知道表名就知道全部端点。

**两个独立鉴权体系，别混**：

- **超级管理员**（`_superusers`）：开发期你自己用——管理实例、建表、进 `/_/` 后台。全权，绕过所有访问规则。
- **应用用户**（你建的 auth 类型表，如 `users`）：应用最终用户登录，受表的访问规则限制。全新实例只有 `_superusers`，没有应用用户表，要先建 auth 表并建账号才有"用户登录"。

**登录拿 token → 之后带 token 调用**：
```
POST /api/collections/<账号表>/auth-with-password
  body: {"identity":"<邮箱或用户名>","password":"..."}
  →     {"token":"<JWT>","record":{...}}
```
之后每个请求带 `Authorization: Bearer <token>`（v0.39.7 实测 Bearer 前缀可用）。token 会过期，用 `POST /api/collections/<账号表>/auth-refresh`（带旧 token）换新。登录失败返回 `{"message":"Failed to authenticate.","status":400}`。

**每张表的固定端点**（把 `<表>` 换成你的表名）：
```
GET    /api/collections/<表>/records            列表 (?filter= ?sort= ?page= ?perPage= ?expand=)
GET    /api/collections/<表>/records/<id>        单条
POST   /api/collections/<表>/records            新建
PATCH  /api/collections/<表>/records/<id>        更新
DELETE /api/collections/<表>/records/<id>        删除
POST   /api/collections/<表>/auth-with-password  登录（仅 auth 表）
POST   /api/collections/<表>/auth-refresh        刷新 token（仅 auth 表）
GET    /api/files/<表>/<记录id>/<文件名>          下载上传的文件
GET    /api/realtime                            实时订阅（SSE）
GET    /api/health                              健康检查（无需鉴权）
```

**查看 / 导出表结构**：
- 浏览器看：打开 `<地址>/_/` 用超管登录 → admin 后台左侧是所有表，点进去看字段、记录、访问规则，每张表还有 "API Preview" 示例。`/api/collections` 直接在浏览器打是 401（要超管 token），所以看结构走 `/_/` 后台。
- 程序取：超管登录后 `GET /api/collections` 返回所有表的完整结构（字段/类型/规则），这是最接近"机器可读 spec"的东西。

开发期用超管调 API 的例子：
```bash
B=http://127.0.0.1:8090
TOKEN=$(curl -s -X POST "$B/api/collections/_superusers/auth-with-password" \
  -H 'Content-Type: application/json' \
  -d '{"identity":"<管理员邮箱>","password":"<密码>"}' | jq -r .token)
curl -s "$B/api/collections" -H "Authorization: Bearer $TOKEN" | jq '.items[].name'
```

**前端调用一律用 SDK，别手拼 fetch**：
```js
import PocketBase from "pocketbase"
const pb = new PocketBase(location.origin)              // 和前端同源
await pb.collection("users").authWithPassword(email, password)  // 登录，自动存 token
const items = await pb.collection("expenses").getFullList()     // 之后请求自动带 token
pb.authStore.isValid   // 是否已登录
pb.authStore.clear()   // 退出登录
```
