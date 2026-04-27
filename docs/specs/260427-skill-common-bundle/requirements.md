# 需求文档

## 简介

支持同一组织下的多个 skill 共享公共代码和资源（约定放在 `_common/` 目录）。要求开发时的目录结构和运行时一致，让 skill 用同一个相对路径访问 `_common/`，避免"开发能跑、上线就断"的情况。同一个 session 中可能并存多个组织的 skill，每个 skill 只能访问自己组织的 `_common/`，互不干扰。

## 名词约定

- **组织（org）**：skill 的归属单位。skill 的标准标识形如 `org/skill_name`，前半段是组织名，后半段是 skill 名。
- **`_common/`**：组织内多个 skill 共享的代码或资源目录，与 skill 平级。
- **skill_root**：每个 session 的本地技能快照目录，session 启动时把要用到的 skill 拷贝到这里。
- **运行态**：skill 实际在 session 中被调用执行时所看到的目录结构。
- **开发态**：开发者在本地编辑 skill 源码时所处的目录结构。

## 需求

### 需求 1 - 同组织 skill 之间共享公共代码

**用户故事：** 作为 skill 开发者，我希望同组织的多个 skill 可以共用一份代码或资源，免得在每个 skill 里重复维护一份。

#### 验收标准

1. 当组织下存在 `_common/` 目录时，组织内任一 skill 在运行时应能通过相对路径 `../_common/<文件名>` 访问到该目录下的内容。
2. 当 skill 在开发态使用 `../_common/` 引用某文件能成功解析，那么该 skill 在 session 中运行时使用同一引用路径也应能成功解析。
3. 当组织下没有 `_common/` 目录时，session 启动应正常完成，不应报错。

### 需求 2 - 多组织 skill 在同一 session 中并存

**用户故事：** 作为用户，我希望一个 session 里可以同时使用来自不同组织的 skill，并且每个 skill 只能看到自己组织的 `_common/`。

#### 验收标准

1. 当 session 同时加载了组织 A 和组织 B 的 skill，组织 A 的 skill 通过 `../_common/` 应只看到组织 A 的 `_common/` 内容，看不到组织 B 的。
2. 当组织 A 和组织 B 各自有同名文件 `_common/utils.py` 但内容不同，两个文件应能在 session 中共存，互不覆盖。
3. 当组织 A 和组织 B 各自有同名 Python 模块 `_common`，组织 A 的 skill 在执行时执行 `from _common import xxx` 应导入组织 A 的版本，不应被组织 B 的版本遮蔽。

### 需求 3 - skill 包格式

**用户故事：** 作为 skill 平台维护者，我希望 skill_registry 输出的 zip 包结构清晰，blade-agent 能直接对应到运行态目录结构。

#### 验收标准

1. 当 skill_registry 打包某个 skill 时，zip 顶层应直接放 `_common/` 与若干 skill 目录（skill 目录名只保留 skill 名本身，不再带 `org__` 前缀）。
2. 当 blade-agent 下载并解压 zip 包时，应把顶层 `_common/` 放到 `skill_root/<org>/_common/`，把每个 skill 目录放到 `skill_root/<org>/<skill>/`。
3. 由于 blade-agent 与 skill_registry 同步发布、不存在过渡期，blade-agent 不需要兼容历史扁平格式。

### 需求 4 - 开发态与运行态目录结构一致

**用户故事：** 作为 skill 开发者，我希望本地开发时的目录结构和 session 中运行时的目录结构完全一致，避免出现"本地调通了但部署后路径找不到"的情况。

#### 验收标准

1. 当开发者在本地组织根目录下放置 `_common/` 与多个 skill，目录树形如 `<org_root>/_common/`、`<org_root>/<skill>/`，那么 session 启动后 skill_root 中对应组织的目录树应保持一致：`skill_root/<org>/_common/`、`skill_root/<org>/<skill>/`。
2. 当开发者在 skill 中使用 `../_common/<文件>` 引用资源，本地直接执行该 skill 与在 session 中执行该 skill 应得到相同的文件内容。

### 需求 5 - skill 不应感知自己所属组织名

**用户故事：** 作为 skill 开发者，我希望写 skill 代码时不需要在路径中硬编码自己所属的组织名，否则同一份代码搬到另一个组织就要改路径。

#### 验收标准

1. 当 skill 代码里使用 `../_common/` 引用文件时，无论该 skill 被归到哪个组织，引用代码不应改动。
2. 当 skill 内部代码不应出现形如 `../<org_name>/_common/` 的硬编码路径。

### 需求 6 - API 字段值变更

**用户故事：** 作为 web 前端开发者，我希望后端目录结构变更不会破坏现有 API 契约。

#### 验收标准

1. 当目录结构改造完成后，API 返回的 `dir_name` 字段值会从 `org__skill` 形式变成 `org/skill` 形式，前端应仍能正常工作（不应有把 `__` 当作分隔符做格式解析的代码）。
2. 当目录结构改造完成后，前端应停止把 `dir_name` 用作 React key、URL 段或缓存键，改用 `skill_id`（标准标识 `org/skill`）。
