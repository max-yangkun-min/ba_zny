"""房间共享文件。

见 docs/specs/260901-chat-rooms/design.md §8。沿用 260724 已拍板的形态：**平台只保
证存储与房间隔离，不挂跨用户文件系统**。智能体要用群文件是拉进自己工作区处理、
再把产出写回来，不是把这块存储挂到它的沙盒里。

文件名是唯一标识，且**不允许出现路径分隔符**——房间共享存储是个平面空间，不是
一棵目录树。这样"路径穿越"这类问题在这里根本无从表达，而不是靠一层层校验去挡。
"""

from __future__ import annotations

import os
import re
import shutil
import tempfile
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import BinaryIO

# 单个文件上限。群文件是用来交换材料的，不是网盘；大到这个量级的东西该走别的路。
MAX_FILE_BYTES = 100 * 1024 * 1024
MAX_NAME_LENGTH = 120

# 文件名里允许留下的字符。其余一律换成 "-"：既挡掉路径分隔符和控制字符，
# 也避免各操作系统对特殊字符的不同处理在后面变成古怪的 bug。
_UNSAFE_NAME_CHARS = re.compile(r"[^\w.\-（）()\[\]【】 ]", re.UNICODE)


class ChatRoomFileError(RuntimeError):
    """文件名非法、太大、或者不存在。"""


class ChatRoomFileTooLarge(ChatRoomFileError):
    pass


@dataclass(frozen=True, slots=True)
class ChatRoomFile:
    name: str
    size: int
    updated_at: str

    def view(self) -> dict[str, object]:
        return {"name": self.name, "size": self.size, "updated_at": self.updated_at}


def safe_file_name(raw: str) -> str:
    """把用户或智能体给的名字压成一个安全的平面文件名。

    这里刻意**不是**校验+拒绝，而是规范化：一个名字里带空格或括号的文件不该传不
    上来。真正危险的东西（路径分隔符、`..`、控制字符、前导点）在规范化之后不可能
    残留，所以不需要再单独挡一遍。
    """
    name = unicodedata.normalize("NFC", raw).strip()
    # 只取最后一段：既处理 "a/b/c.txt" 也处理 Windows 的 "a\\b\\c.txt"
    name = name.replace("\\", "/").rsplit("/", 1)[-1]
    name = _UNSAFE_NAME_CHARS.sub("-", name)
    name = name.strip(". ")
    if len(name) > MAX_NAME_LENGTH:
        stem, dot, ext = name.rpartition(".")
        if dot and len(ext) <= 16:
            keep = MAX_NAME_LENGTH - len(ext) - 1
            name = f"{stem[:keep]}.{ext}"
        else:
            name = name[:MAX_NAME_LENGTH]
    if not name:
        raise ChatRoomFileError("文件名不能为空")
    return name


class ChatRoomFileStore:
    """每个房间一个平面目录。房间删除时整个目录一起清掉。"""

    def __init__(self, root: Path) -> None:
        self._root = Path(root)

    def room_dir(self, room_id: str) -> Path:
        # room_id 由服务端生成（room_<hex>），不接受外部输入，所以这里只做一次
        # 兜底断言而不是完整校验——真出现异常值说明上游已经坏了，早失败早发现。
        if "/" in room_id or ".." in room_id:
            raise ChatRoomFileError(f"invalid room id: {room_id}")
        return self._root / room_id

    def list(self, room_id: str) -> list[ChatRoomFile]:
        directory = self.room_dir(room_id)
        if not directory.is_dir():
            return []
        files: list[ChatRoomFile] = []
        for entry in directory.iterdir():
            if not entry.is_file() or entry.name.startswith("."):
                continue
            stat = entry.stat()
            files.append(
                ChatRoomFile(
                    name=entry.name,
                    size=stat.st_size,
                    updated_at=datetime.fromtimestamp(
                        stat.st_mtime, tz=timezone.utc
                    ).isoformat(),
                )
            )
        files.sort(key=lambda f: f.updated_at, reverse=True)
        return files

    def save(self, room_id: str, name: str, stream: BinaryIO) -> ChatRoomFile:
        """存一个文件。同名覆盖——群里发第二版就是要替掉第一版。

        边写边计字节数，超限立刻停手并删掉半个文件：先收完再检查等于让任何人都能
        用一个超大上传把磁盘写满。
        """
        safe = safe_file_name(name)
        directory = self.room_dir(room_id)
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / safe
        # 临时文件必须每次唯一。用固定的 ``.<name>.part`` 时，两个人同时传同名文件
        # 会写到同一个路径：一个把另一个的内容截断，先完成的那次 ``replace`` 又把
        # 路径搬走，后一个直接 FileNotFoundError。
        handle_fd, partial_name = tempfile.mkstemp(
            dir=directory, prefix=f".{safe}.", suffix=".part"
        )
        partial = Path(partial_name)
        written = 0
        try:
            with os.fdopen(handle_fd, "wb") as handle:
                while True:
                    chunk = stream.read(1024 * 1024)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > MAX_FILE_BYTES:
                        raise ChatRoomFileTooLarge(
                            f"文件超过 {MAX_FILE_BYTES // (1024 * 1024)}MB 上限"
                        )
                    handle.write(chunk)
            # replace 是原子的：读的人要么看到旧版、要么看到完整新版，不会看到半个。
            partial.replace(target)
        except BaseException:
            partial.unlink(missing_ok=True)
            raise
        stat = target.stat()
        return ChatRoomFile(
            name=safe,
            size=stat.st_size,
            updated_at=datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
        )

    def path_of(self, room_id: str, name: str) -> Path:
        """取一个已存在文件的路径。名字先规范化，所以拿不到目录外的东西。"""
        target = self.room_dir(room_id) / safe_file_name(name)
        if not target.is_file():
            raise ChatRoomFileError(f"文件不存在: {name}")
        return target

    def delete(self, room_id: str, name: str) -> bool:
        target = self.room_dir(room_id) / safe_file_name(name)
        if not target.is_file():
            return False
        target.unlink()
        return True

    def purge_room(self, room_id: str) -> None:
        shutil.rmtree(self.room_dir(room_id), ignore_errors=True)
