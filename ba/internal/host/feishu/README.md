# 飞书连接身份与引用

管理页的 `remove` 与停用不同：携带用户所见的 `expected_connection_id`，调用 SW disconnect 确认成功/已不存在后才清空 BA 旧绑定和能力目录，仅保留已验证 PAT。SW 保存的旧凭据和接收转发由该接口移除，历史审计和飞书后台应用保留。失败或结果不明可以原 ID 重试，CAS 和目标 ID 检查保护新绑定；不会自动开始新关联。成功后的目录临时不可读仍返回 disconnected 与 `catalog_unavailable`，不恢复旧应用。

BA 保存 SW 连接 ID、用户 PAT、启用状态及能力选择；第三方凭据由 SW 管理。已取得的 SW View、授权和诊断响应还会更新公开的应用 ID 与账号名称缓存。连接器目录只投影 `public_binding` 的 `connection_id`、`app_id`、`account_label`，不展开加密 State，也不为每次 Context 加载请求 SW。

外发确认卡的账号名称使用 `account_label`（SW 核验机器人时从飞书 bot info 的 `app_name` 取得），名称为空时显示「飞书机器人」，不拼接应用 ID。应用 ID 仍在完整绑定的 `connectionStamp` 中参与冻结校验。`Preview.Account` 本身也参与 `ActionDigest`：改名前生成的卡片保留原快照，执行时若重建的预览不同，会按既有校验拒绝并提示重新申请，不迁移旧卡或放宽摘要。收件人名称暂继续由共享确认卡从来源 place 展示；生成预览时尚未解析已核验来源，把名称加入 Preview 会改变冻结摘要，而将其排除又会改变现有摘要语义，因此本次不增加 `to_labels` 或远端查询。

公开身份进入既有 `connector-catalog` Context contribution。相同身份沿用 ContextProjector 去重，切换应用或连接时内容修订会发布新上下文。旧状态缺少 `app_id` 时保留现有连接与工具能力，并明确身份未知；下一次 View/check/finish 可补齐。

目录身份只说明当前连接。工具返回的 `reference_scope` 记录外部引用出生时的连接与应用；模型必须将原查询引用与原 scope 一起传递，不能为历史 ID 补上当前身份。普通查询即可提供新 scope，不强制工具调用顺序。发送结果未知时查询原操作记录，避免重复发送；旧连接回执不能代表当前连接的新操作。

执行身份仍由网关注入隐藏的固定 `connection_id`，调用者不能覆盖。BA 不注入或重写 `reference_scope`；SW 根据引用归属校验具体操作。公开缓存的身份不会成为授权依据。

SW 新域操作通过 `operations` 的 `tool_name` 与 `capability_id` 更新本地目录映射，schema 仍由受控 HTTP MCP 逐次发现，不从授权元数据伪造。旧消息工具保留按身份和会话类型的检查，目录中的新操作按本地已提交能力集合检查；`authorize`、`permissions`、轮询和核验不会提交执行选择，只有 `finish` 会提交。显式 `enable=false` 可保留停用，订阅暂停/恢复独立于 BA 启用。平台权限错误不会清除整个托管连接。

通用绑定、PAT 与文件传输实现已移到 [managedconnectors](../managedconnectors/)，本包只装配飞书权限策略。文件使用 SW 私有 artifact API，经固定当前连接的鉴权代理传输，默认单文件最多20MiB。上传复用原业务 request_id；SDK 只能提供明确的附件流，不能提供远程地址。智能体沿既有 FileAccess 的 files.read/write 授权读写当前会话，复用 PinnedRoot 和严格路径解析。仅在受控 SW 工具需要 artifact_id 时内部暂存并注入，显式 artifact_id 与 files.read 冲突时拒绝；下载忽略远程 download_path，按私有ID获取，经大小与SHA256验证后校验后写入隔离输出目录；重名按工作区上传策略自动换名，排他创建保证不覆盖已有文件。

未在 BA 启用的操作会向 SW authorization-plans 查询具体恢复要求；本地选择不等于飞书缺权。不支持的本人已读状态不生成卡片。可信 SW 的失败及明确 partial 结果可携带恢复要求，绑定当前连接、应用、实际调用和执行来源，再进入 PA；固定身份和具体 scope 由 SW 判定，BA 不猜测。补权契约及二维码核验见 [设计](../../../../../docs/specs/261028-feishu-recovery-contract/design.md)。
