"""将子进程捕获的字节流解码为文本，不依赖 chardet。

解码优先级：
1. UTF-8（严格解码；若存在 BOM 则先剥离）
2. GBK（在 UTF-8 无效时覆盖简体中文 Windows 控制台常用的 CP936/GB2312 家族字节）

各操作系统共用同一逻辑：Linux/mac 上多为 UTF-8，一般不会落到 GBK；即使调用也无副作用。
"""

from __future__ import annotations


def decode_shell_output(data: bytes) -> str:
    if not data:
        return ""
    if data.startswith(b"\xef\xbb\xbf"):
        data = data[3:]
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        pass
    try:
        return data.decode("gbk")
    except UnicodeDecodeError:
        return data.decode("gbk", errors="replace")
