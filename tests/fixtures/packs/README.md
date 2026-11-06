# 案件台演示包

`case-desk-lite/` 是演示 B 的测试输入，不随产品作为内置业务包交付。
代码侧预检覆盖导入、QuickJS 识别、SQL 去重、标签复用与保密 hook；它不能替代真实
BA、runner 和沙盒的整体验收。当前验收状态以 #4329 的证据评论为准。

## 包的约定

- `fn/court.js` 读取事件的字符串 payload，或对象中的 subject/body/text/content；
  同时出现「传票」和「案号」才返回匹配。案号后的连续非分隔内容作为原始案号，
  不承担通用法律文书识别。标签为 `case:<案号>`，原始日期交给助手理解，不自行猜日期。
- `persona.md` 指引助手使用本包的动态记录工具，按案号更新同一条记录。
- `ui/board.html` 使用标准隔离页面桥，显示案件/期限、订阅刷新、分页、打开案件对话。
  不使用外部字体、脚本、CDN 或直接网络请求。
- manifest 中的 `PreToolUse` command hook 使用沙盒现有 Python CLI，读取标准输入。
  针对 lazy tool 的 send/reply/forward/publish 操作名以及 Bash 中对应命令，发现连续
  18 位身份证号形状时返回 exit 2 和脱敏反馈。它演示现有可恢复 hook 机制，不是完整
  的身份信息识别或所有发送入口的强制安全策略；未匹配的操作和已脱敏重试照常继续。

## 真实验收顺序

先按环境负责人交接的说明部署待验提交，确认公网 Go 入口、后台 Python、runner、
可靠存储和真实 BSS 沙盒正常。不要通过直接在公网端口起 uvicorn 绕过 Go 接口。

1. 使用同一个测试用户导入包。开发环境管理员可调用
   `POST /api/packs/import {"directory":"<服务端可见的绝对包目录>"}`；它仅在非 production
   环境启用。也可将 `pack.json` 作为 manifest、其余三个文件作为 files，通过已鉴权
   的 SDK `client.packs.save(manifest, files)` 保存。版本内容不可覆盖；修改过包内容后
   使用新版本号或新的独立测试数据库，不重置已有用户数据。
2. 确认 profile 里出现 `case-desk-lite.board`，Web 左侧显示「案件台」，首次打开为空表。
3. 发 `POST /api/packs/case-desk-lite/events`：

   ```json
   {"type":"mail","dedupe_key":"case-desk-demo:1234:one","payload":{"subject":"法院传票，案号 1234","body":"开庭日期为2026-12-18，请准备开庭材料。"}}
   ```

4. 记录返回的 event ID、route session ID、持久 request/execution ID。`GET .../events/{id}`
   的 delivered 仅代表已消费输入：还要确认对应执行结束、历史有该次输入和来源卡、
   工具路由真实执行成功、`cases` 的 id=1234 行及期限落库、页面无刷新自动出现该行。
   点「打开对话」应进入同一个 session。截图保留案件台、来源卡与工具结果。
5. 同去重键再发，确认 event ID 不变、没有新增消费/执行。换成 `...:two` 发同案号事件，
   确认 route/session 不变，第二个持久请求只消费一次，执行结束。再发送一条普通用户
   输入并等其执行结束，证明后续对话能继续。
6. 在新执行中用真实沙盒 hook 检查模拟发送参数（不要发送真实邮件）：含假身份证号
   收到反馈，改成脱敏文本后可继续。hook 失败不能用 Python 单测通过冒充沙盒验证。
7. 停用包，检查页面、动态工具、触发和新运行准备中的 hook/persona 全部撤销；旧页面
   深链与旧工具调用被拒绝。再启用，案件数据和标签对话仍在。已启动运行沿用其既有
   准备快照，停用验证应针对新准备的运行。
8. 留下待验 commit、镜像/进程版本、用户和沙盒身份、事件/请求/执行归属、关键日志与
   截图/录屏路径。分别标注真实运行和受控预检结果，不以 HTTP 202、入队或空闲代替完成。

本地预检：

```bash
PACK_TEST_POSTGRES='<本地测试库>' go test -race ./ba/internal/packevents -run '^TestCaseDeskFixture' -count=1
uv run pytest -q -n 0 --run-process tests/test_case_desk_fixture.py
```
