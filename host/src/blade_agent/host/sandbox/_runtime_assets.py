"""Select Linux runtime assets for the destination BSS, including remote ARM nodes."""

from pathlib import Path


def binary_for_architecture(native: Path, architecture: str) -> Path:
    if not architecture:
        raise RuntimeError("BSS destination runtime architecture is unavailable")
    machine = {"amd64": 62, "arm64": 183}.get(architecture)
    if machine is None:
        raise RuntimeError(f"Unsupported BSS runtime architecture: {architecture}")
    for candidate in (native.parent / f"linux-{architecture}" / native.name, native):
        try:
            with candidate.open("rb") as stream:
                header = stream.read(20)
        except OSError:
            continue
        if (
            len(header) == 20 and header[:6] == b"\x7fELF\x02\x01"
            and int.from_bytes(header[18:20], "little") == machine
        ):
            return candidate
    raise RuntimeError(f"Missing linux-{architecture} BSS runtime asset: {native.name}")
