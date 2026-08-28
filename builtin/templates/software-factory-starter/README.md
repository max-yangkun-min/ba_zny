# 软件工厂起步骨架

React + Vite + TypeScript + Tailwind CSS v4 + shadcn/ui + PocketBase 的通用技术起点。**不含具体业务场景**——`src/App.tsx` 是自检示例页，开始做需求时替换掉；`index.html` 里的 `<title>` 也是骨架占位名 `software-factory-starter`，一起换成应用自己的名字，不然浏览器标签页会一直显示骨架的名字。

除基础技术栈外还预装了三个常用但不预接线的库，覆盖大部分应用会用到的能力，用到再 `import`，不用不影响构建体积：
- **echarts**——图表、看板、地理态势类可视化（折线/柱状/散点/地理坐标系都不依赖外部地图瓦片服务，离线部署也能用）
- **@tanstack/react-query**——请求 PocketBase 或其他接口时的服务端状态管理
- **wouter**——应用需要不止一个页面时的路由

## 为什么有这个模板

软件工厂新建应用时，技术选型本身就有不确定性：每个项目各自决策一遍框架、包管理器、UI 组件库，容易出现风格不统一、部署阶段才暴露兼容性问题的情况。这份骨架把这类一次性决策提前做掉，项目照着起步，不用每次重新选型；不是强制约束，具体应用要不要换掉某个组件，按需求判断。

## 目录约定

```
src/
  components/ui/   24 个 shadcn/ui 组件（表单输入/反馈/数据展示/导航浮层）
  lib/
    pb.ts          PocketBase 客户端（同源地址，不硬编码）
    utils.ts       shadcn/ui 的 cn() 工具
  App.tsx          自检示例页，替换成真实业务界面
  main.tsx         应用入口，挂了 TooltipProvider + Toaster
pb_migrations/      PocketBase 数据表结构（automigrate 自动写入，提交进代码库）
deploy/             Dockerfile + entrypoint.sh，已经按 PocketBase 单容器发布的标准写法预置好，见下面「发布上线」
```

`pb_data/`、`.pb/`（本地实例运行数据）和 `pb_public/`（前端构建产物）不进代码库，见 `.gitignore`。

## 开始使用

```bash
pnpm install

# 需要后端数据时（可选，纯前端应用可跳过）：
blade pocketbase start

pnpm dev
```

`vite.config.ts` 的开发代理会自动读取 `.pb/instance.json` 里 `blade pocketbase start` 分配的端口，不用手动配置。

## 发布上线

`deploy/` 下的 `Dockerfile`、`entrypoint.sh` 已经按 PocketBase 单容器发布的标准写法
（`deploy`/`pocketbase` 两个技能定的规范）预置好了，不用从零生成；`docker-compose.yaml`/
`meta.yaml` 这两份部署清单改由 `blade app deploy up` 按参数现场生成，骨架里不再预置：

1. `pnpm build`（执行项目声明的 `tsc -b && vite build`，并输出到 `pb_public`；发布前必须做，开发期前端跑 Vite dev server，线上没有构建产物就没有前端）。
2. 把 `Dockerfile` 里的 `__SANDBOX_IMAGE__` 换成 `blade app deploy sandbox-image` 拿到的实际镜像标签。
3. `blade app deploy pick-port` 拿一个空闲的宿主端口。
4. 执行（容器内端口固定是 `entrypoint.sh` 里 PocketBase 监听的 `8090`，`--host-port` 换成
   上一步拿到的端口）：

   ```bash
   blade app deploy up \
     --container-port 8090 --host-port <上一步拿到的端口> \
     --persist-path /app/pb_data
   ```

`entrypoint.sh` 已经处理好一个容易漏掉的安全点：PocketBase 管理端（`/_/`）跟业务 API 同端口
对外，这个平台目前没有反代帮忙拦截，容器启动时会用一个随机高强度密码把超管账号先认领掉——
不这么做的话，谁先访问 `/_/` 谁就能通过首次启动的设置向导拿到管理员权限，是一个真实存在过的
风险（多个已发布应用复现过：容器直接跑 `pocketbase serve`，没有任何账号认领步骤）。这个密码
只在容器内部生成和使用，不会被打印、记录或发送到任何地方，之后也不需要、也不应该有人用它
登录 `/_/`——业务数据的增删改都走应用自己的界面，表结构变更走 `pb_migrations/`。
