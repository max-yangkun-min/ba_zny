"""生成 adb 认证用的 RSA 密钥对。

adb 的密钥不是"标准 PEM 就完事"，两端各有要求：

- 私钥：PKCS#1（``BEGIN RSA PRIVATE KEY``）的 PEM。adb 只认这个格式，
  PKCS#8（``BEGIN PRIVATE KEY``）会被拒绝。
- 公钥：一段 base64，内容是一个很小的自定义二进制头 + SSH wire 格式的
  RSA 公钥。它不是 PEM，也没有任何标准封装。

所以这里手工拼那个 524 字节的头——这是 RFC 4253 的 ``ssh-rsa`` 公钥格式，
外加 adb 自己的 mod/exp/rdata 结构。
"""

from __future__ import annotations

import base64
import struct

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

#: adb 公钥头的魔数（见 AOSP adb_auth.cpp 的 ADB_PUB_KEY）。少了它 adbd 会
#: 直接丢弃这个公钥，用户那边表现为"点了允许但一直连不上"。
_ADB_PUBKEY_MAGIC = b"AndroidPubKey\0"


def _ssh_string(value: bytes) -> bytes:
    """SSH wire 格式的长度前缀字符串（RFC 4251 §5）。"""
    return struct.pack(">I", len(value)) + value


def _ssh_mpint(value: int) -> bytes:
    """SSH 的 mpint：大端、最高位为 1 时补一个 0x00 防止被当成负数。"""
    if value == 0:
        return b""
    raw = value.to_bytes((value.bit_length() + 7) // 8, "big")
    if raw[0] & 0x80:
        raw = b"\x00" + raw
    return _ssh_string(raw)


def _adb_public_blob(public_key: rsa.RSAPublicKey) -> bytes:
    numbers = public_key.public_numbers()
    # 头部：魔数 + 4 字节占位 + 两个固定小整数（adb 的格式要求，含义见 AOSP）。
    head = (
        _ADB_PUBKEY_MAGIC
        + struct.pack("<I", 0)
        + struct.pack("<I", 3)
        + struct.pack("<I", numbers.e)
        + struct.pack("<I", 0)
        + struct.pack("<I", 0)
        + struct.pack("<I", 0)
        + struct.pack("<I", numbers.n.bit_length())
    )
    key = _ssh_string(b"ssh-rsa") + _ssh_mpint(numbers.e) + _ssh_mpint(numbers.n)
    return head + _ssh_string(key)


def generate_adb_keypair() -> tuple[str, str]:
    """生成一对 adb 用的密钥，返回 (PKCS#1 PEM 私钥, base64 公钥)。"""
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.TraditionalOpenSSL,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    public_b64 = base64.b64encode(_adb_public_blob(private_key.public_key())).decode("ascii")
    return private_pem, public_b64


def adb_public_line(public_b64: str, *, comment: str = "blade-agent") -> str:
    """手机 ``adb_keys`` 文件里的一行：base64 公钥 + 空格 + 备注。"""
    return f"{public_b64} {comment}\n"
