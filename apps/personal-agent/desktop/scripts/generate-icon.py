"""Regenerate with: uv run --no-project --with pillow python scripts/generate-icon.py

Run from desktop/. The PA idle avatar is the source for every desktop icon.
Pillow is only needed when regenerating the committed Windows asset.
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

desktop = Path(__file__).resolve().parent.parent
target = desktop / "assets" / "icon.ico"
target.parent.mkdir(parents=True, exist_ok=True)
with Image.open(desktop.parent / "public" / "avatars" / "idle.png") as avatar:
    avatar.convert("RGBA").save(
        target,
        sizes=[(size, size) for size in (16, 20, 24, 32, 40, 48, 64, 128, 256)],
    )
    # NSIS assisted install/uninstall pages require a 164 × 314 RGB bitmap.
    sidebar = Image.new("RGB", (164, 314), (17, 19, 21))
    draw = ImageDraw.Draw(sidebar)
    draw.rounded_rectangle((16, 20, 47, 24), radius=2, fill=(180, 201, 235))
    draw.text((16, 40), "Personal\nAgent", font=ImageFont.load_default(size=22), fill=(232, 235, 240), spacing=5)
    thumbnail = avatar.convert("RGB").resize((132, 132), Image.Resampling.LANCZOS)
    mask = Image.new("L", thumbnail.size)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, 131, 131), radius=24, fill=255)
    sidebar.paste(thumbnail, (16, 121), mask)
    draw.text((16, 275), "YOUR DESKTOP ASSISTANT", font=ImageFont.load_default(size=9), fill=(143, 163, 193))
    sidebar.save(target.parent / "installerSidebar.bmp")
