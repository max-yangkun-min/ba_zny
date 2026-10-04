# Python 格式契约收拢（#3272）

## 需求与边界

历史文本与 API 标量格式遵循 Python 3.12，长期保留这份格式契约。新建只依赖标准库的 pycompat，统一数值、真值、str/repr、JSON 字符串与有序 JSON、微秒时间格式。调用方保留孤立代理字符 marker、有序对象结构、子任务暂停字段顺序和验签逻辑。

## 设计

浮点采用 Python 的固定/科学计数阈值与 .0；整数用 big.Int 保留精度。repr 按 Python 选择引号，转义控制字符和不可打印 Unicode；普通 map 排序，有序 JSON API 保留源对象顺序。JSON 按 ensure_ascii=False，不转义 HTML 和 U+2028/U+2029；非法 UTF-8 遵循 Go 的 U+FFFD 替换。时间截断到微秒，UTC 输出 +00:00。

删除四个领域包中的重复标量函数，保留领域结构与原有错误处理。auth.pythonBool、historyNumber 和 license.writeCanonical 不动。不新增环境变量、版本协商、Python 业务结构或 PR job。

## 验证与退出

先用 Python 3.12 标准库生成固定 golden，覆盖 issue 指定数字、引号、控制字符、Unicode 与时区。生成器不接入 CI。两条真实边界回归先在旧实现验证失败：工具结果 ANSI repr，以及有序答案的 U+2028/U+2029。迁移后跑 projections/sessions/loop/server 契约与现有 parity 测试，快照变化只允许 issue 列出的格式修正。新增投影 benchmark，在同机相同负载下前后各 10 次比较，目标回退不超过 3%。

I1：保留现有流式/历史投影和 parity fixture；I2/I3/I4/I5/I6：不修改对应链路；I7：#3270 已合并，本项独立 PR，可独立回滚。
