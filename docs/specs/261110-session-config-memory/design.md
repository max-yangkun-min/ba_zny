# 配置读取不加载整份历史

关联 #4371，基线 aa8b6ac12。此前 `get_session_config` 通过 `history_store` 只取 header，却支付全文件摘要、JSON 解析、分支投影及缓存驻留的成本。

本次在 history 模块增加独立 header 读取器，按 LF 逐行解析，到首个有效 `session_header` 即返回；manager 的模型与 thinking 选择逻辑不变。不增加缓存、环境变量、公共接口或格式迁移。

读取不获取 writer 锁，与原快照读取一样允许遇到追加中的尾行。单次读取保持一个打开的文件，原子替换不会混合两个文件；读取长度限于打开后的文件大小，不随持续追加无限延长扫描。缺失文件返回空 header，空行和损坏 JSON 行跳过；尾部未写完的 UTF-8 字符忽略，之前的 UTF-8 损坏仍报错。找到 header 后不检查无关正文。

`@runner_read` 保持原位：同一次 runner 响应的并行 loader 共享 detached 配置，下一 scope 重新读取，避免新增跨请求失效规则。配置文件仍按既有优先级覆盖 header 的 thinking（包括 null），模型仍按 index → header → default 选择。

消费方包括 runner 的 model-config/run-spec/context、公开 session configuration、会话信息、token 计数及 prompt 构造。已有 `asyncio.to_thread` / 同步线程池边界保留，新增读取不增加 event loop 上的 IO。`console_selection` 和真正构造上下文的调用仍需要完整 store，保留原路径。SDK、内置 Web、扩展和 PA 通过原接口消费相同字段，无需改接线。

本次不改历史事件、实时/历史投影、runner 执行及 PA 输入/恢复机制（I1–I5 的协议和所有权未变），不宣称完成 PA 主链路整体验收。不做 tokenizer、完整历史缓存预算与生命周期治理，不部署。

回归使用真实临时文件与 index，验证不调用完整历史 load、字段优先级、半写入尾行、文件替换、writer 锁与并行 request scope；相关 runner/公开配置测试覆盖原消费契约。性能证据仅来自合成历史，脚本与结果保存在 `~/artifacts/ba-session-config-memory-20261110/`，不读取用户历史。
