# 独立硬审记录

审查日期：2026-10-22。按 `.claude/skills/dev/SKILL.md` 的 bug / 安全 / 性能硬审要求，检查当前 `git diff HEAD`（包括 staged 与 unstaged）的全部 38 个变更文件，并追查 PA 鉴权、SDK 登录弹窗、共享 daemon 生命周期与当前安装的 electron-builder 26.15.3 NSIS 模板。

## 发现

### P2：覆盖安装会清除用户已启用的开机启动

- **位置**：`apps/personal-agent/desktop/installer.nsh:1-7`，关联 `desktop/src/main.ts:130-134`。
- **触发条件**：用户在已安装的客户端启用开机启动，再运行同产品新版安装包进行覆盖安装。
- **原因**：electron-builder 的覆盖安装会调用旧卸载器并传入 `--updated`。固定版本模板 `templates/nsis/uninstaller.nsh` 在判断 `${isUpdated}` 前无条件调用 `customUnInstall`。当前自定义钩子不区分更新与真正卸载，启动旧程序的 `--prepare-uninstall` 分支，调用 `setLoginItemSettings({ openAtLogin: false })`，随后继续删除登录项。新版启动不会恢复这个系统偏好。
- **影响**：用户安装新版后，下次登录 Windows 不再自动启动客户端，本机连接无法按先前设置恢复。设置 JSON 保留并不能保留已删除的 Windows 登录项。
- **最小修复**：在自定义卸载宏中用 `${IfNot} ${isUpdated}` 包围 `--prepare-uninstall` 与登录项清理，仅真正卸载时清除开机启动。覆盖安装沿用 NSIS 既有关闭进程流程；托管 daemon 的父进程监视器负责父进程退出后的清理。
- **验证建议**：Windows 实机先启用开机启动，覆盖安装后核对设置开关及实际登录启动；另行真正卸载，确认登录项被移除、旧 daemon 退出。

此问题已先向主代理报告；本次独立审查未修改源码或提交。

## 其他检查结论

未发现其他有充分代码证据的 P0/P1 问题。已核对：配对接口使用 PA session owner、现有全局 Origin 校验与 no-store；配对 key 不经过桌面 IPC 状态返回；主进程拒绝 iframe/登录弹窗调用特权 IPC；弹窗不加载 preload；导航限制 PA/BA/OAuth；暂停先持久化后停止 daemon；启动仅恢复已配对且登录身份匹配的连接；退出/账号变化/服务切换停止旧 daemon；共享 daemon 状态根据分块 stderr 反馈更新；生产打包携带固定 daemon 路径并与 PA 云端镜像隔离。

## 验证边界

本次是独立代码审查与依赖模板核对，未重复运行 `tasks.md` 已记录的全套测试，也未把那些既有运行结果视为本次重新验证的证据。

**未验证 Windows 实机**。安装、覆盖安装、卸载、原生托盘、Windows 登录项、开机启动与实际部署的 PA→BA→OAuth 登录配对仍需 Windows 实机验收。以上 P2 来自固定版本安装器模板与应用调用链的静态证据，未声称已在 Windows 重现。

## 修复记录

主代理已采用上述最小修复：仅 `${IfNot} ${isUpdated}` 时执行卸载清理。安装包重新编译验证，Windows 实机升级与卸载仍列为待验收。
