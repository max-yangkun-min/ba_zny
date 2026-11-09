# 清理已退役的 mobiled 镜像输入

关联 #4354，基线 `c6bfbc65e76f5453a73ecc485e80765a0cec1769`。

## 问题与不变量

#4345 已删除 mobiled 源码，手机改为 daemon 设备。发布镜像仍从不存在的目录复制源码，导致 beta.78 两个架构都在 BuildKit 求解阶段失败。镜像不得继续构建或携带已经退役的 mobiled；不恢复旧手机隧道或补造空模块来绕过错误。

## 改动与消费方

从 `cicd/Dockerfile.release`、`cicd/Dockerfile` 删除整个 mobiled-build 阶段及最终镜像的 COPY。前者供正式与分支镜像流水线使用，后者供本地开发镜像使用。同步删除两个 dockerignore 中 mobiled 的包含/排除规则。

runner、runtime-source 构建入口没有 mobiled 引用，保持原有输入。移动连接器的历史说明和 Kotlin 注释不是镜像构建输入，不在本次改动范围。不修改执行协议、数据库、基础镜像或发布流程，不部署、不创建新版本。

## 验证与发布

- 原始失败证据：release run 42558578234，amd64/arm64 均在 COPY mobiled 时报告目录不存在。
- 检查四个构建输入中不再存在 mobiled、最终镜像没有对已删除阶段的引用，其他构建阶段和内容保持原样；执行 diff 空白检查。
- 55 不执行构建、压测或大规模测试。247 的根分区 100% 已满，本次未清理现有服务数据，也未进行完整镜像构建。
- PR CI 与自动审查结果记录在 PR；完整 amd64/arm64 镜像构建仍待验证，不将静态检查视为发布验收。
- beta.78 已有 SDK 和 runtime-source 产物，禁止移动或复用 tag。合入后需要用下一个未占用的 beta tag 重新构建，确认两注册表多架构 manifest 与源提交后再部署。
