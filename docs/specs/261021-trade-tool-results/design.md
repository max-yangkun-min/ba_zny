# Trade Advisor Code Mode 线上排查

关联 #3800。基于真实研究会话2026-1021-0557-da3zqpgq排查。最初按用户要求仅保留本地commit，后续优先发布main新版beta并验证preview；验收后用户授权将记录纳入现有统一登录PR。

## 已确认事实

应用的小文本仅返回研究/数据集摘要，完整值在structuredContent；Code Mode按设计读取完整结构化值，普通调用优先显示已有文本。原会话取到行情后不断猜测数据集读取工具，不能因此断言Code Mode实现有bug。

#3783（de70354197a73e59554c32d0476366315fc6575a）于2026-10-21合入main，提供code_mode_run和类型化程序绑定。preview实际BA为v2612.0.0-beta.39、源码4f0172cf365dea7eca6dc056e0e56b2edd25d33a；runner为v2612.0.0-beta.38、源码5be75d5f8c48c4a1341685d9e39a9fbbc482430c。两者均早于该功能合并，原会话无法使用尚未部署的新能力。

## PA对比与选择

PA直接暴露业务工具，实际小结果写入模型文本；TA设计以Code Mode批量处理完整数据，仅将摘要回模型，两种设计用途不同。不能因旧环境缺少Code Mode就将TA全部改成PA普通工具调用。

已准备过PA式统一文本/文件结果桥接候选，单测和构建通过，但没有真实部署验收。确认版本落后后停止该候选，不提交应用行为改动，不改变冻结研究或升级共享PA。候选patch另存本地large-artifacts，供确有独立需求时参考。

本期先从main的cf88e94adc4cd089670d2c90600255d61aee5e94发布v2612.0.0-beta.40，更新preview BA和runner，保留数据与配置。验收必须覆盖实际code_mode_run、搜索返回的codeName/outputSchema、真实行情批量计算与正式交付。发布成功、版本200或模拟工具成功均不能替代真实业务验收；未完成前保持issue开放。

## 发布与部署验收（2026-10-21）

- Release：v2612.0.0-beta.40；source cf88e94adc4cd089670d2c90600255d61aee5e94；Actions 39554258679 全绿。BA/runner 的 amd64、arm64 和 GHCR/ACR 清单均发布，JS 两包 npm beta 与 Python 2612.0.0b40 可读，LTS latest 未更改。
- preview BA 和 runner-a 都已运行该 tag 与 source revision，healthy、重启0。升级同时从新版BA镜像提取runner配套CLI到新目录；保留原配置、持久挂载、身份及用户数据。
- VM备份：`/opt/box-deploy/backups/pre-code-mode-beta40/`，包含配置基线与SQLite一致性备份。对照备份核验64个配置文件及.env，内容无变化。数据库schema修订与旧版本相同。
- 真研究：`cf0f0da6-3a18-4099-aa16-07708d635f59`；BA会话 `2026-1021-0634-saseub1b`；模型DeepSeek 4.1 Flash；只指定1个证券，未宣称完成全行业扫描。
- 浏览器完成提交、流式进度与结果显示；后台状态completed、error=null，耗时2分28秒，正式交付no_recommendation，产物为表格和报告两份。刷新后状态与报告仍可回看。
- 历史出现10次code_mode_run：其中1次预检查发现空值处理和语法问题，前置业务调用为0，模型修正后继续成功；9次程序完成。真实读取冻结上下文、通达信日K/交易日历、公司行动等资料，完成程序计算、保存产物及正式提交，未再猜测未注册的数据集工具。公司行动来源缺失等限制保留在正式报告，不以模拟数据补齐。
- Python计算曾尝试包内MCP入口未成功，随后实际导入同一包的compute模块计算；本轮证明了Code Mode应用闭环，不把它称为包内MCP适配的完整验收。后续如需优化工具路径应独立追踪，不能重新把已部署与未部署混为引擎bug。

PA式候选没有提交应用改动，也没有部署；本次修复是将已合入main的能力正确部署到preview。旧失败研究保持原状态，不改写历史。
