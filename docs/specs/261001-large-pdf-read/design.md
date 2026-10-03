# 大型 PDF 的有界输入通路

关联 #3230、#3143；基线 `61fa1c848c860787f00cdb85ed27f38104def9a8`。

## 边界

实际 26,885,030 字节、四页扫描 PDF 的 `Read(pages="1")` 原本可以返回一张预览；新 runner 的整文件 20 MiB 预检、8 MiB TCP 帧和转换入口的第二个 20 MiB 限制使它失败。增加上限、仅提取选页或借用 workspace 下载都不能同时覆盖大扫描单页、运行时任意路径和 desktop daemon。

本次所有 PDF 使用同一输入通路；图片、附件、Office 和普通文本不改。外部 native-agent provider 的工具仍由其原入口执行，不宣称迁移到本实现。

## 不变量与接口

1. 文件仍由所属执行环境读取。`read_file_chunk` 复用 daemon 的 `resolveFilePath`、`agent_access`、鉴权及 runtime generation admission；不让 Python 用客户端提交的路径打开宿主文件。明确的 Read 保持进程可读路径权限，附件的 confined root 不变。
2. 新方法复用既有 TCP / desktop WebSocket RPC 帧，不增加 socket、票据、后台传输、版本协商或文件句柄会话。旧 helper 不认识方法时明确失败，不回退整文件传输。server、runner 和 helper 需同次配套更新。
3. 请求字段为 `path, offset, length, agent_access`；`length` 最大 256 KiB。后续块还提交首次得到的 `total_size, modified_ns`。返回必含 `offset, total_size, modified_ns, content_base64`；首块另含 `sha256`。时间戳用十进制字符串，避免跨 JSON 数字精度损失。
4. 每次只打开一个常规文件，拒绝目录和特殊文件。首块以 32 KiB 缓冲扫描首次观察到的固定文件长度、计算 SHA-256，再读选定块；读前后复核 size/mtime。后续块复核同一 size/mtime。runner 校验偏移、必需字段、原始/编码块长度、完整长度和最终 SHA-256，因此原子替换或保留时间戳的同大小变化也不能静默拼接成成功结果。
5. `Environment.ReadFileStream` 在两个 adapter 共用一个惰性 reader。仅一个请求在途，内存不随总文件大小累积。关闭或取消 reader 停止后续请求和正在等待的 RPC；没有远端临时文件或持久句柄需要释放。
6. runner 通过既有 authenticated `ConvertRichFile` HTTP 请求发送 reader、准确 Content-Length 和 SHA-256。PDF 整步沿用 120 秒预算。Python 校验身份和输入声明后逐块写临时文件，验证长度/哈希成功才转换。创建、写入、关闭、清理和转换都离开 event loop；ExitStack 与已有 cancellation-safe helper 保持资源所有权，取消不会先删仍被 worker 使用的文件。
7. 转换继续使用原 `read_document` 和 `render_pdf_pages_as_data_urls`：文字按请求顺序保留重复页，最多 20 个选择项；扫描预览排序/去重、最多两张、base64 总预算 384 KiB。原页码、总页数、无 pages、非视觉模型、metadata 和错误语义不重新实现。
8. `read_document` 对无效页码或文档抛出的 `ValueError` 在转换路由映射为 HTTP 400，并原样保留 `detail`。页码解析器和 20 项上限不改；临时文件或预览渲染器的 `ValueError`、转换内部 `RuntimeError` 和普通 I/O 故障仍为 HTTP 500，磁盘空间不足沿用 507。此映射修复配套 box 验收发现的错误详情丢失；基线也未捕获解析异常，不将它归因为本次流式传输的新回归。

## 资源边界与未解决的限制

这里的“有界”是传输缓冲及帧大小，不是任意 PDF 的全进程资源保证。第一遍校验加传输使源文件读取两遍；Python 临时磁盘使用量约为一个完整源文件，随输入长度增长。未找到可直接套用到任意运行时 Read 的既有总文件大小契约；远程电脑传输的 2 GiB、聊天房间上传的 100 MiB 和旧整块 daemon 文件接口的 32 MiB 都是其他入口的约束。本次不默加 512 MiB 等新产品上限，也不增加配额或并发框架。

- 长度必须非负且合法，实际输入不能超出声明；少字节或哈希不符失败，不转换半文件
- 磁盘 ENOSPC / EDQUOT 返回 HTTP 507，保留 finally 清理；其他 I/O 错误保持失败
- 取消、断连、失败均清理临时文件；已开始的同步转换须等 worker 结束后清理，不能把 Python thread 取消误当作已经停止
- 初始 daemon 校验只扫描固定初始长度，不追随增长，并在每个 32 KiB 块间检查本地 120 秒期限。取消停止调用方等待，不直接停止远端 dispatch；远端按自身期限退出并释放 admission/描述符。正在阻塞的 OS 读取本身仍须返回后才能检查期限，未增加跨协议取消状态
- 现有 PDF 解码器/`get_pixmap()` 的 RSS 和解析耗时仍受页面复杂度影响；输出图片预算不等于解码内存上限。120 秒调用预算也不等于可以强杀同步 PDF 转换线程
- 并发多个大 PDF 仍可能耗尽临时磁盘；临时目录若挂载 tmpfs，也会占用对应内存额度。此项无绝对临时磁盘/decoder RSS 上限，不将有界传输宣传为无界输入安全保证

## 验证

daemon 测试覆盖 >20 MiB 文件的完整字节身份、256 KiB 块界、真实 TCP 帧、runtime generation、显式运行时路径与受限 root。execution 测试覆盖两个 adapter、旧方法错误、缺字段、错误偏移、截断、超大编码、同大小内容变化、size/mtime 变化、断连与取消，不允许隐式 fallback。

真实 Python 转换使用四页累计大文件和一页单扫描大文件，覆盖 `1`、`3,1,3`、`2-4` 的文本、metadata、原页数与图片完全一致；小 PDF、非视觉模型和 20 页规则回归。实际 Request.stream 禁止调用 request.body；上传中断、转换中取消、校验失败和磁盘失败核验临时资源删除。runner dispatcher 测试经真实 HTTP 发送 27 MiB 输入，验证未走 binary Read、原路径与结果语义。

云端测试不能代替 box 或 Windows 真机验收。Windows 交叉编译仅证明编译边界；最终部署验收需配套 helper、server、runner，核验原四页样本与单大页、工作区/home/tmp/符号链接、desktop 路径、取消和失败清理。

### 当前云端证据（2026-10-01）

- 新 daemon 大文件测试先因 `unknown_method` 失败，接入新方法后通过；27 MiB 源文件的真实 TCP 响应为 349,744 字节。首遍校验的本地期限用注入时钟验证，读完一个 32 KiB 块后到期，不启动下一块；不等同于声称调用方取消已停止远端读取。
- execution/tools/serverapi 三包通过；execution/tools 整包及 daemon 新增 chunk 用例 race 通过。daemon 包除受限云环境的既有 AF_UNIX listener 用例外通过；该用例单独复跑仍因 socket 未创建失败。Windows amd64 daemon 测试二进制交叉编译成功。
- Python 三文件共 74 项源码测试通过，包含大型真实扫描 PDF、页序/重复/20 页限制、小 PDF、取消发生于创建/写入/转换、断连、校验失败和 507 清理。
- 使用仓库 `_compile_modules` 相同的 Cython 3.2.9 / setuptools 80.9.0 设置，将两个变更路由编译为 `.so` 后显式加载；同样 74 项通过，测试前后均确认 `internal_runner` 与 `internal_daemon_call` 从 `.so` 加载。不是仅编译 smoke，也不是全镜像所有模块的 native 验收。
- 额外将实际 26,885,030 字节原回归样本送进新 `internal_runner.so`：原 SHA-256 `eb22b95fc3f81f22ab6fb914cded7460bb28dcf35110c45431d0abc3e84c5397`，`pages="1"` 返回 `total_pages=4` / 一张预览。
- 修改路由 Pyright 为零错误，相关 Ruff 与 `git diff --check` 通过。以上均为未发布工作树的云端证据，最终 commit 的 box 验收尚未执行。

### 页码错误详情补充验证（2026-10-01）

配套 box 验收发现 `0`、`2-1` 和 21 个重复选择项返回通用 HTTP 500；新增 ASGI HTTP 测试先重现此问题，再验证路由将文档 `ValueError` 映射为 400 并保留原文，临时文件也已删除。`1-21` 同样验证原上限提示；内部错误、普通 I/O 错误及临时文件/预览渲染器的 `ValueError` 仍返回 500。恢复的 `f38bfc0170191401e12b8041d5fc757524079692` 源码加此未发布修改后，三文件 79 项源码测试及加载新编译 `.so` 的相同 79 项均通过，包含大 PDF、取消和 507 清理；Ruff、Pyright 通过。此补充尚未代替最终镜像的端到端验收。
