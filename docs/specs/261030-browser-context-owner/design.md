# 浏览器任务缓存按服务器与稳定身份恢复

关联 #3859。标签组保留了会话 ID，却没有其所属身份；同地址退出再登录另一账号会把旧 ID 送给正确拒绝它的服务端。

Chrome session storage 用一个 assistantContextOwner 标记当前缓存池的规范化 server URL 与稳定 user ID，不存 token、用户名或正文。OAuth 登录/刷新完成后沿已有 scope 队列核对身份，先关闭旧连接；同身份保留组与会话，身份改变撤掉旧绑定、控制与任务轮询。WS auth_ok 新增当前已验证 user_id（原 user 显示名不变），覆盖 API key 与 worker 重启恢复。它复用路由已解析身份，无额外 Python IO 或逐 token 工作。过期 socket 的消息不再写当前状态；旧 refresh 继续遵守原 coordinator 的废止检查。

身份未知不猜测历史缓存归属，只清理本地会话引用，不删除服务端任务/历史，不拒绝 WebSocket 或正常新任务，不加入版本握手。尚未关联会话的页面组不指向任何账号任务，保留给当前用户继续工作。

真实扩展验收发现首次新建任务可先于 auth_ok：因此新绑定不再提前持久化会话 ID，而是复用 pendingBindAcks 参与本次 register；服务器验证归属并回 bound 后才落本地组/绑定。现有已归属同身份的会话恢复同样参与 ACK，保持暂停/恢复、活动标签与控制语义。不增加额外状态机、权限层或身份查询请求。

验证：真实 Python WS 鉴权/会话隔离回归含稳定 ID；执行实际 owner/清理函数验证 A→B、同用户重登、服务变更、未知归属与首连空组。真实 Chromium 侧栏使用实际 App、adapter 与 owner 函数，覆盖换账号后旧聊天消失、当前凭据创建和发送新任务、换地址及晚到响应；外部 BA/SDK send 为受控边界。另加载真实 unpacked extension、HTTP/WS/Socket.IO 故障夹具，验证首建、接管、恢复与原会话连续性。没有用真实个人账号登录或发送消息，也未部署。
