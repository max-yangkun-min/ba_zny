from __future__ import annotations

import base64
import io
import json
import random
from concurrent.futures import ThreadPoolExecutor

import pytest
from PIL import Image

from blade_agent.host.sessions import image_assets
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.host.sessions.image_assets import ImageAssetStore


def picture(size=(2400, 1200), mode="RGB"):
    output = io.BytesIO()
    Image.new(mode, size, "white").save(output, "PNG")
    return output.getvalue()


def inline(raw):
    return {
        "type": "image_url",
        "image_url": {
            "url": "data:image/png;base64," + base64.b64encode(raw).decode(),
            "detail": "high",
        },
    }


def opaque_screenshot():
    # An opaque RGBA PNG under the old 3 MiB/2000px limits, like browser captures.
    image = Image.frombytes("L", (800, 400), random.Random(7).randbytes(800 * 400))
    output = io.BytesIO()
    image.convert("RGBA").save(output, "PNG", compress_level=0)
    return output.getvalue()


def test_wire_budget_reencodes_existing_assets_without_dropping_images(tmp_path):
    store = ImageAssetStore(tmp_path / "session")
    raw = opaque_screenshot()
    part = store.put(raw)
    asset = part["image_url"]["url"].rsplit("/", 1)[1]
    manifest = store.root / f"{asset}.model-v1.json"
    meta = json.loads(manifest.read_bytes())
    meta.pop("encoding_revision")
    # Reproduce an already-generated .84 derivative, not only a new upload.
    (store.root / f"{asset}.model-v1").write_bytes(raw)
    manifest.write_text(json.dumps(meta))
    messages = [{"role": "user", "content": [part] * 4}]
    before = json.dumps(messages)
    wire = store.materialize(messages)
    assert len(wire[0]["content"]) == 4
    assert json.dumps(messages) == before
    assert (store.root / asset).read_bytes() == raw
    for image_part in wire[0]["content"]:
        encoded = image_part["image_url"]["url"]
        data = base64.b64decode(encoded.split(",", 1)[1])
        assert len(data) <= image_assets.MODEL_IMAGE_MAX_BYTES < len(raw)
        with Image.open(io.BytesIO(data)) as decoded:
            assert decoded.size == (800, 400)
            assert decoded.format == "JPEG"
    assert store.materialize(messages) == wire


def test_budget_preserves_real_transparency(tmp_path):
    image = Image.open(io.BytesIO(opaque_screenshot()))
    image.putpixel((0, 0), (0, 0, 0, 0))
    output = io.BytesIO()
    image.save(output, "PNG", compress_level=0)
    store = ImageAssetStore(tmp_path / "session")
    part = store.put(output.getvalue())
    wire = store.wire_url(part["image_url"]["url"])
    data = base64.b64decode(wire.split(",", 1)[1])
    assert len(data) <= image_assets.MODEL_IMAGE_MAX_BYTES
    with Image.open(io.BytesIO(data)) as decoded:
        assert decoded.mode == "RGBA"
        assert decoded.getchannel("A").getextrema()[0] < 255


def test_unbound_client_uses_wire_budget_and_preserves_detail():
    from blade_agent.host.llm.images import compress_message_images

    part = inline(opaque_screenshot())
    messages = [{"role": "user", "content": [part]}]
    wire = compress_message_images(messages)
    payload = wire[0]["content"][0]["image_url"]
    assert payload["detail"] == "high"
    assert len(base64.b64decode(payload["url"].split(",", 1)[1])) <= image_assets.MODEL_IMAGE_MAX_BYTES
    assert messages[0]["content"][0] == part


def test_unbound_client_does_not_send_oversized_original_on_encoding_failure(monkeypatch):
    from blade_agent.host.llm.images import compress_message_images

    def fail(*args):
        raise ValueError("image cannot meet budget")

    monkeypatch.setattr(image_assets, "_encode_image", fail)
    with pytest.raises(ValueError, match="cannot meet budget"):
        compress_message_images([{"role": "user", "content": [inline(picture())]}])


def test_resource_preserves_original_and_reuses_bounded_wire_cache(
    tmp_path, monkeypatch
):
    store = ImageAssetStore(tmp_path / "session")
    raw = picture()
    part = store.externalize(inline(raw))
    url = part["image_url"]["url"]
    assert not url.startswith("data:")
    assert part["image_url"]["width"] == 2000
    assert (store.root / url.rsplit("/", 1)[1]).read_bytes() == raw
    first = store.wire_url(url)
    with Image.open(io.BytesIO(base64.b64decode(first.split(",", 1)[1]))) as image:
        assert image.size == (2000, 1000)
    monkeypatch.setattr(base64, "b64encode", lambda _: pytest.fail("cache miss"))
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert list(pool.map(store.wire_url, [url] * 8)) == [first] * 8
    # A deleted or differently scoped resource cannot be retrieved from the cache.
    with pytest.raises(ValueError):
        ImageAssetStore(tmp_path / "other").wire_url(url)
    (store.root / url.rsplit("/", 1)[1]).unlink()
    with pytest.raises(FileNotFoundError):
        store.wire_url(url)


def test_wire_metadata_and_log_references(tmp_path):
    store = ImageAssetStore(tmp_path / "session")
    part = store.externalize(inline(picture()))
    from blade_agent.host.sessions.compaction.token_budget import _estimate_image_part_tokens
    unknown = {"type": "image_url", "image_url": {"url": part["image_url"]["url"]}}
    assert _estimate_image_part_tokens(unknown) >= _estimate_image_part_tokens(part)
    assert "width" not in unknown["image_url"]
    original = [{"role": "user", "content": [part]}]
    token = image_assets.current_wire_images.set({})
    try:
        wire = store.materialize(original)
        assert set(wire[0]["content"][0]["image_url"]) == {"url", "detail"}
        assert wire[0]["content"][0]["image_url"]["detail"] == "high"
        logged = image_assets.reference_payload(wire)
        assert "data:image" not in json.dumps(logged)
        assert "data:image" not in json.dumps(original)
        assert "2400x1200" in wire[0]["content"][1]["text"]
    finally:
        image_assets.current_wire_images.reset(token)


def test_history_reads_preserve_legacy_images_and_branches(tmp_path, monkeypatch):
    root = tmp_path / "session"
    history = root / ".blade/history/session.jsonl"
    history.parent.mkdir(parents=True)
    entries = [
        {
            "kind": "message",
            "id": "user",
            "parent_id": None,
            "message": {
                "role": "user",
                "content": "请看附件",
                "_runtime_content": [
                    {"type": "text", "text": "[附件: chart.png]"},
                    inline(picture()),
                ],
            },
        },
        {
            "kind": "message",
            "id": "reply",
            "parent_id": "user",
            "message": {"role": "assistant", "content": "hello"},
        },
        {"kind": "rewind_marker", "target_id": "user"},
    ]
    original = "".join(json.dumps(entry) + "\n" for entry in entries).encode()
    history.write_bytes(original)
    def fail(*_args, **_kwargs):
        raise AssertionError("A history read must not write image assets")

    monkeypatch.setattr(image_assets, "atomic_write", fail)
    store = JsonlHistoryStore(root, local_writes=True)
    assert store.active_branch == "user"
    assert [row["id"] for row in store.all_entries()] == ["user", "reply"]
    assert history.read_bytes() == original
    assert not (history.parent / ".session.jsonl.lock").exists()
    JsonlHistoryStore(root, local_writes=True)
    assert history.read_bytes() == original


def test_exif_transparency_and_small_jpeg(tmp_path):
    store = ImageAssetStore(tmp_path / "session")
    image = Image.new("RGB", (60, 30), "white")
    output = io.BytesIO()
    exif = image.getexif()
    exif[274] = 6
    image.save(output, "JPEG", exif=exif)
    part = store.put(output.getvalue())
    assert (part["image_url"]["width"], part["image_url"]["height"]) == (30, 60)
    part = store.put(picture((300, 300), "RGBA"))
    wire = store.wire_url(part["image_url"]["url"])
    with Image.open(io.BytesIO(base64.b64decode(wire.split(",", 1)[1]))) as decoded:
        assert decoded.mode == "RGBA"


def test_concurrent_cold_encoding_and_eviction(tmp_path, monkeypatch):
    store = ImageAssetStore(tmp_path / "session")
    part = store.put(picture((100, 50)))
    url = part["image_url"]["url"]
    original_encode = base64.b64encode
    calls = []

    def counted(data):
        calls.append(len(data))
        return original_encode(data)

    monkeypatch.setattr(base64, "b64encode", counted)
    with ThreadPoolExecutor(max_workers=8) as pool:
        encoded = list(pool.map(store.wire_url, [url] * 8))
    assert len(calls) == 1
    assert len(set(encoded)) == 1
    monkeypatch.setattr(image_assets, "_CACHE_BYTES", 1)
    other = store.put(picture((20, 10)))
    store.wire_url(other["image_url"]["url"])
    store.wire_url(url)
    assert len(calls) == 3


def test_history_copy_read_does_not_rebind_images(tmp_path):
    import shutil

    original = tmp_path / "old"
    history = JsonlHistoryStore(original, local_writes=True)
    history.append(
        {
            "kind": "message",
            "message": {"role": "user", "content": [inline(picture((40, 20)))]},
        }
    )
    restored = tmp_path / "new"
    shutil.copytree(original, restored)
    original_history = (original / ".blade/history/session.jsonl").read_bytes()
    shutil.rmtree(original)
    imported = JsonlHistoryStore(restored, local_writes=True)
    url = imported.entries()[0]["message"]["content"][0]["image_url"]["url"]
    # Rebinding belongs to explicit ImportHistory, never a GET/read.
    assert "/sessions/old/" in url
    assert (restored / ".blade/history/session.jsonl").read_bytes() == original_history


@pytest.mark.asyncio
@pytest.mark.parametrize("vision", [False, True])
async def test_actual_request_boundary_resolves_only_vision_images(
    tmp_path, monkeypatch, vision
):
    from blade_agent.host.llm.client import OpenAICompatLLMClient
    from blade_agent.host.llm.config import LLMProfile
    from blade_agent.host.sessions.image_assets import ImageAssetLLMClient

    store = ImageAssetStore(tmp_path / "session")
    part = store.put(opaque_screenshot())
    client = OpenAICompatLLMClient(
        LLMProfile(
            model="test",
            api_key="test",
            api_base="https://unused.test/v1",
            supports_vision=vision,
            model_capabilities_resolved=True,
        )
    )
    captured = []

    async def stream(*args, **kwargs):
        captured.append(args[2])
        return {"role": "assistant", "content": "done", "_finish_reason": "stop"}

    monkeypatch.setattr(client, "_do_stream", stream)
    if not vision:
        monkeypatch.setattr(
            store, "materialize", lambda _: pytest.fail("text model read images")
        )
    scoped = ImageAssetLLMClient(client, store)
    await scoped.complete([{"role": "user", "content": [{"type": "text", "text": "describe"}, part]}])
    serialized = json.dumps(captured)
    assert ("data:image/" in serialized) == vision
    assert "/api/sessions/" not in serialized
    if vision:
        wire_part = captured[0]["messages"][0]["content"][1]
        assert len(base64.b64decode(wire_part["image_url"]["url"].split(",", 1)[1])) <= image_assets.MODEL_IMAGE_MAX_BYTES
    if not vision:
        assert "image removed" in serialized


def test_model_image_normalizes_animation_and_cmyk(tmp_path):
    store = ImageAssetStore(tmp_path / "session")
    first = Image.new("RGB", (60, 30), "red")
    second = Image.new("RGB", first.size, "blue")
    output = io.BytesIO()
    first.save(
        output, "PNG", save_all=True, append_images=[second], duration=100, loop=0
    )
    part = store.put(output.getvalue())
    wire = store.materialize([{"role": "user", "content": [part]}])
    raw = base64.b64decode(wire[0]["content"][0]["image_url"]["url"].split(",", 1)[1])
    with Image.open(io.BytesIO(raw)) as image:
        assert getattr(image, "n_frames", 1) == 1
    assert "first frame" in wire[0]["content"][1]["text"]
    output = io.BytesIO()
    Image.new("CMYK", (2400, 1200), "white").save(output, "JPEG")
    assert store.put(output.getvalue())["image_url"]["width"] == 2000


def test_inline_supplement_is_externalized_before_entering_runtime_history(tmp_path):
    from blade_agent.host.orchestrator.chat_history import _inject_image_attachments

    store = ImageAssetStore(tmp_path / "session")
    token = image_assets.current_image_store.set(store)
    try:
        prepared = _inject_image_attachments([inline(picture((40, 20)))], tmp_path)
    finally:
        image_assets.current_image_store.reset(token)
    assert prepared[0]["image_url"]["url"].startswith("/api/sessions/session/media/")
    assert "base64" not in json.dumps(prepared)


@pytest.mark.asyncio
async def test_history_read_legacy_images_never_migrates(tmp_path, monkeypatch):
    import asyncio

    root = tmp_path / "session"
    history = root / ".blade/history/session.jsonl"
    history.parent.mkdir(parents=True)
    original = json.dumps({"kind": "message", "id": "old", "message": {
        "role": "user", "content": [inline(picture((80, 40)))],
    }}) + "\n"
    history.write_text(original)

    def fail(*_args, **_kwargs):
        raise AssertionError("A history read must not migrate images")

    monkeypatch.setattr(ImageAssetStore, "put", fail)
    store = await asyncio.to_thread(JsonlHistoryStore, root)
    assert store.active_branch == "old"
    assert history.read_text() == original
