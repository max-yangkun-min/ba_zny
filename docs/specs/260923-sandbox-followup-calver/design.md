# 沙盒跟发版本与应用版本对齐（#2516）

## 问题

原 workflow 从全局最高 `sandbox-v*` tag 拆出三段号并递增 patch。现有 `sandbox-v2610.0.0-beta.49` 会被拆成 `2610.0.50`，产生与应用 Release 不对应的沙盒镜像版本。

## 调整

变更检测仍比较本次发布 commit 与从该 commit 可达的最新沙盒 tag，避免拿别的交付线作为内容基准。同一版本的正式 tag 排在 beta/rc 后，避免下一次发布继续拿旧 beta 作为基线。检测到 `docker/sandbox-images/` 有变化后，沙盒 tag 使用本次已验证的应用 Release tag，将 `v2610.0.0` 映射为 `sandbox-v2610.0.0`。原有正式版、非 maintenance 门槛保持。历史 tag 不改；如果目标 tag 已存在，`git tag` 直接失败，不覆盖产物。

## 验证

用 shell 校验正式版、fix 版及带预发布后缀的版本映射；检查 workflow YAML 可解析，确认变更检测命令未改变。此 PR 不触发 Release。
